"""Run real loopback HTTP checks against a generated server binary."""

import base64
import hashlib
import http.client
import json
from http.cookies import SimpleCookie
import os
from pathlib import Path
import signal
import subprocess
import sys
import tempfile
import time
import unittest

from agent_socket import AgentSocket, METRICS_PATH
from replay_env import local_redis, process_environment


BINARY = Path(sys.argv.pop(1)).resolve()
HAS_SESSION = "redis" != "off"
HAS_VIEWS = "false" == "true"


class ServerSmokeTest(unittest.TestCase):
    def start_server(self, *arguments, address="127.0.0.1:0", app_env="production", dotenv=None, **settings):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        if dotenv is not None:
            (Path(self.directory.name) / ".env").write_text(dotenv, encoding="utf-8")
        log = Path(self.directory.name) / "server.log"
        environment = {
            **process_environment(), "APP_ENV": app_env, "SERVER_ADDR": address, **settings
        }
        if redis := local_redis():
            environment["REDIS_URL"] = redis
        else:
            environment["SESSION_DRIVER"] = "memory"
        if HAS_SESSION:
            key = base64.b64encode(os.urandom(32)).decode("ascii")
            environment["APP_KEY"] = f"base64:{key}"
            environment["SESSION_SECURE_COOKIE"] = "false"
            environment["SESSION_COOKIE"] = "smoke_session"

        self.stderr_path = Path(self.directory.name) / "stderr.log"
        with log.open("wb") as output, self.stderr_path.open("wb") as errors:
            self.server = subprocess.Popen(
                [BINARY, *arguments],
                cwd=self.directory.name,
                env=environment,
                stdout=output,
                stderr=errors,
            )
        self.addCleanup(self.stop_server)

        deadline = time.monotonic() + 10
        while time.monotonic() < deadline:
            if self.server.poll() is not None:
                self.fail(f"server exited before listening ({self.server.returncode})\n{log.read_text()}\n{self.stderr_path.read_text()}")
            for line in log.read_text().splitlines():
                if line.startswith("Listening on "):
                    host, port = line.removeprefix("Listening on ").rsplit(":", 1)
                    self.address = ("127.0.0.1" if host == "0.0.0.0" else host, int(port))
                    return
            time.sleep(0.05)
        self.fail(f"server did not announce a listener\n{log.read_text()}\n{self.stderr_path.read_text()}")

    def stop_server(self):
        if self.server.poll() is None:
            self.server.terminate()
            try:
                self.server.wait(timeout=8)
            except subprocess.TimeoutExpired:
                self.server.kill()
                self.server.wait()

    def request(self, route, headers=None, expected_status=200):
        connection = http.client.HTTPConnection(*self.address, timeout=8)
        self.addCleanup(connection.close)
        connection.request("GET", route, headers=headers or {})
        response = connection.getresponse()
        if response.status != expected_status:
            self.fail(f"HTTP {response.status} for {route}: {response.read(512)!r}")
        return response

    def start_agent(self, cidrs="127.0.0.1/32", **settings):
        token = os.urandom(32).hex()
        self.start_server(app_env="testing", WEARBASE_AGENT_ALLOWED_CIDRS=cidrs, **settings,
                          WEARBASE_AGENT_TOKEN_SHA256=hashlib.sha256(token.encode()).hexdigest())
        return token

    def test_agent_disabled_by_default(self):
        self.start_server(app_env="testing")
        AgentSocket(self, status=404)
        AgentSocket(self, path=METRICS_PATH, status=404)

    def test_agent_read_only_metrics_isolated_from_diagnostics(self):
        token = os.urandom(32).hex()
        diagnostic = self.start_agent(WEARBASE_METRICS_TOKEN_SHA256=hashlib.sha256(token.encode()).hexdigest())
        agent = AgentSocket(self, diagnostic)
        key = agent.receive()["event_id"]
        AgentSocket(self, token, status=401)
        AgentSocket(self, diagnostic, path=METRICS_PATH, status=401)
        AgentSocket(self, path=METRICS_PATH, status=401)
        AgentSocket(self, token, path=METRICS_PATH, status=403, Cookie="not-a-session")
        AgentSocket(self, token, path=METRICS_PATH, status=403, Origin="https://admin.example.test")
        AgentSocket(self, token, path=METRICS_PATH + "?test=1", status=400)
        reader = AgentSocket(self, token, path=METRICS_PATH)
        reader.send("metrics_query", request_id="read", scope="summary")
        self.assertEqual(reader.receive(), {"kind": "metrics_error", "request_id": "read",
                                            "code": "not_configured"})
        for kind in ("ack", "result", "heartbeat"):
            reader.send(kind, event_id=key)
            self.assertEqual(reader.receive()["kind"], "metrics_error")
        agent.send("result", event_id=key, result_json='{"ok":true}')
        self.assertEqual(agent.receive()["error_message"], "ack_required")
        agent.send("ack", event_id=key)
        self.assertEqual(agent.receive()["kind"], "accepted")
        self.stop_server()
        for log in [self.stderr_path, Path(self.directory.name) / "server.log"]:
            self.assertFalse(token in log.read_text())

    def test_agent_read_only_metrics_limits_shared_by_connections(self):
        token = os.urandom(32).hex()
        self.start_server(app_env="testing", WEARBASE_AGENT_ALLOWED_CIDRS="127.0.0.1/32",
                          WEARBASE_METRICS_TOKEN_SHA256=hashlib.sha256(token.encode()).hexdigest())
        AgentSocket(self, token, status=404)
        readers = [AgentSocket(self, token, path=METRICS_PATH) for _ in range(4)]
        AgentSocket(self, token, path=METRICS_PATH, status=429)
        for i in range(31):
            reader = readers[i % len(readers)]
            reader.send("metrics_query", request_id=str(i), scope="summary")
            self.assertEqual(reader.receive(), {"kind": "metrics_error", "request_id": str(i),
                                                "code": "not_configured" if i < 30 else "rate_limited"})
        self.assertEqual(reader.receive(), 4429)

    def test_agent_read_only_metrics_uses_real_query_contract(self):
        from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
        from threading import Thread

        class Stub(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_POST(self):
                request = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                body = {"results": [{"name": q["name"], "series": {}} for q in request["queries"]]}
                self.send_response(200)
                self.end_headers()
                self.wfile.write(json.dumps(body).encode())

        server = ThreadingHTTPServer(("127.0.0.1", 0), Stub)
        self.addCleanup(server.server_close)
        Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.shutdown)
        token = os.urandom(32).hex()
        self.start_server(app_env="testing", WEARBASE_AGENT_ALLOWED_CIDRS="127.0.0.1/32",
                          WEARBASE_METRICS_TOKEN_SHA256=hashlib.sha256(token.encode()).hexdigest(),
                          WEARBASE_TRACEWAY_URL=f"http://127.0.0.1:{server.server_port}",
                          WEARBASE_TRACEWAY_READ_TOKEN=os.urandom(32).hex(),
                          WEARBASE_TRACEWAY_PROJECT_ID="test")
        reader = AgentSocket(self, token, path=METRICS_PATH)
        reader.send("metrics_query", request_id="read", scope="summary", audience="postgres")
        result = reader.receive()
        self.assertEqual((result["kind"], result["request_id"], result["items"][0]["probes"]),
                         ("metrics_result", "read", 0))
        reader.send("metrics_query", request_id="custom", scope="summary", query="custom")
        self.assertEqual(reader.receive()["code"], "invalid_query")

    def test_agent_authenticates_before_upgrade(self):
        token = self.start_agent()
        AgentSocket(self, status=401)
        AgentSocket(self, os.urandom(32).hex(), status=401)
        AgentSocket(self, token, status=403, Cookie="not-a-session")
        AgentSocket(self, token, status=403, Origin="https://admin.example.test")
        AgentSocket(self, token, path="/api/v1/agent/stream?test=1", status=400)
        AgentSocket(self, token, status=400, **{"Sec-WebSocket-Key": "invalid"})
        AgentSocket(self, token)
        self.request("/health")
        self.stop_server()
        for log in [self.stderr_path, Path(self.directory.name) / "server.log"]:
            self.assertFalse(token in log.read_text())

    def test_agent_ignores_forwarded_address(self):
        reader = os.urandom(32).hex()
        token = self.start_agent("192.0.2.0/24", WEARBASE_METRICS_TOKEN_SHA256=hashlib.sha256(reader.encode()).hexdigest())
        AgentSocket(self, token, status=403, **{"X-Forwarded-For": "192.0.2.1"})
        AgentSocket(self, reader, path=METRICS_PATH, status=403, **{"X-Forwarded-For": "192.0.2.1"})

    def test_agent_slow_metrics_do_not_block_heartbeat_or_leak_upstream_errors(self):
        from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
        from threading import Event, Thread

        started, release = Event(), Event()

        class Stub(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_POST(self):
                self.rfile.read(int(self.headers["Content-Length"]))
                started.set()
                release.wait(timeout=4)
                self.send_response(403)
                self.end_headers()
                self.wfile.write(b"private upstream response")

        server = ThreadingHTTPServer(("127.0.0.1", 0), Stub)
        self.addCleanup(server.server_close)
        Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.shutdown)
        self.addCleanup(release.set)
        agent = AgentSocket(self, self.start_agent(
            WEARBASE_TRACEWAY_URL=f"http://127.0.0.1:{server.server_port}",
            WEARBASE_TRACEWAY_READ_TOKEN=os.urandom(32).hex(),
            WEARBASE_TRACEWAY_PROJECT_ID="test"))
        agent.receive()
        agent.send("metrics_query", scope="summary", request_id="first")
        self.assertTrue(started.wait(timeout=3))
        agent.send("heartbeat")
        self.assertEqual(agent.receive(), {"kind": "heartbeat"})
        agent.send("metrics_query", scope="summary", request_id="second")
        self.assertEqual(agent.receive(), {"kind": "metrics_error", "request_id": "second",
                                           "code": "busy"})
        release.set()
        self.assertEqual(agent.receive(), {"kind": "metrics_error", "request_id": "first",
                                           "code": "access_denied"})

    def test_agent_metrics_without_configuration(self):
        agent = AgentSocket(self, self.start_agent())
        agent.receive()
        agent.send("metrics_query", request_id="q1", scope="summary")
        self.assertEqual(agent.receive(), {"kind": "metrics_error", "request_id": "q1",
                                           "code": "not_configured"})

    def test_agent_dependency_queries_are_aggregate_only(self):
        agent = AgentSocket(self, self.start_agent())
        agent.receive()
        for dependency in ["postgres", "redis"]:
            for scope, code in [("by_endpoint", "invalid_query"), ("summary", "not_configured")]:
                agent.send("metrics_query", request_id="dep", scope=scope, audience=dependency)
                self.assertEqual(agent.receive(), {"kind": "metrics_error", "request_id": "dep",
                                                   "code": code})

    def test_agent_metrics_reject_cross_scope_and_custom_queries(self):
        agent = AgentSocket(self, self.start_agent())
        agent.receive()
        for params in [
            {"scope": "endpoint", "endpoint": "AuthService/GetSession"},
            {"scope": "endpoint", "audience": "app", "endpoint": "POST /device/v1/sync"},
            {"scope": "summary", "query": "custom"},
            {"scope": "summary", "window_minutes": 0},
            {"scope": "summary", "audience": "postgres", "offset": 0},
        ]:
            agent.send("metrics_query", request_id="scope", **params)
            self.assertEqual(agent.receive()["kind"], "metrics_error")

    def test_agent_probe_and_replacement(self):
        token = self.start_agent()
        agent = AgentSocket(self, token)
        event = agent.receive()
        self.assertEqual(event["kind"], "event")
        self.assertEqual(event["event"]["event_type"], "wearbase.ping")
        key = event["event_id"]
        self.assertEqual(event["event"]["event_id"], key)
        agent.send("heartbeat")
        self.assertEqual(agent.receive(), {"kind": "heartbeat"})
        agent.send("result", event_id=key, result_json='{"ok":true}')
        self.assertEqual(agent.receive()["kind"], "error")
        for kind, fields in [("ack", {}), ("result", {"result_json": '{"ok":true}'}),
                             ("result", {"result_json": '{"ok":true}'})]:
            agent.send(kind, event_id=key, **fields)
            self.assertEqual(agent.receive(), {"kind": "accepted", "event_id": key})
        agent.send("failed", event_id=key, retryable=False, error_message="late")
        self.assertEqual(agent.receive()["kind"], "error")
        AgentSocket(self, status=401)
        agent.send("heartbeat")
        self.assertEqual(agent.receive()["kind"], "heartbeat")
        second = AgentSocket(self, token)
        new_key = second.receive()["event_id"]
        self.assertNotEqual(key, new_key)
        self.assertEqual(agent.receive(), 4409)
        second.send("ack", event_id=key)
        self.assertEqual(second.receive()["kind"], "error")
        second.send("ack", event_id=new_key)
        self.assertEqual(second.receive()["kind"], "accepted")
        second.send("failed", event_id=new_key, retryable=False, error_message="unavailable")
        self.assertEqual(second.receive(), {"kind": "accepted", "event_id": new_key})

    def test_json_access_log_goes_to_stderr(self):
        self.start_server(app_env="local", LOG_FORMAT="json", LOG_CHANNEL="stderr", RUST_LOG="info")
        self.request("/api/version").read()
        self.stop_server()
        events = [json.loads(line) for line in self.stderr_path.read_text().splitlines()
                  if line.startswith("{")]
        self.assertTrue(any(row.get("target") == "laravel::request"
                            and row.get("fields", {}).get("status") == 200 for row in events), events)
        stdout = (Path(self.directory.name) / "server.log").read_text()
        self.assertNotIn("GET /api/version", stdout)

    def test_local_warn_suppresses_access_log(self):
        self.start_server(app_env="local", LOG_FORMAT="json", LOG_CHANNEL="stderr", RUST_LOG="warn")
        self.request("/api/version").read()
        self.stop_server()
        self.assertNotIn("GET /api/version", self.stderr_path.read_text())

    def test_daily_settings_report_how_to_migrate(self):
        for setting in ("LOG_CHANNEL=stderr,daily", "LOG_DAILY_CUSTOM=old-policy"):
            with self.subTest(setting=setting), tempfile.TemporaryDirectory() as root:
                (Path(root) / ".env").write_text(setting + "\n", encoding="utf-8")
                env = process_environment()
                result = subprocess.run([BINARY, "route:list"], cwd=root, env=env,
                                        capture_output=True, text=True, timeout=8)
                self.assertNotEqual(result.returncode, 0)
                self.assertIn("APP_LOG_BOUNDED_FILE", result.stdout + result.stderr)
                self.assertFalse((Path(root) / "storage/logs/bounded").exists())

    def test_health_and_selected_view(self):
        self.start_server()
        self.assertEqual(self.request("/health").read(), b"ok")
        self.assertTrue(self.request("/api/version").read())
        self.request("/health", {"Host": "unconfigured.invalid"}, expected_status=400).read()
        if HAS_VIEWS:
            self.assertIn(b"Laravel view served through Volo-HTTP", self.request("/preview").read())
        else:
            self.request("/preview", expected_status=404).read()

    def test_deployed_version(self):
        self.start_server(app_env="staging", APP_VERSION="v1.0.0+gabc1234", OTEL_RESOURCE_ATTRIBUTES="")
        self.assertEqual(self.request("/api/version").read(), b"v1.0.0+gabc1234")

    def test_laravel_session_on_a_new_connection(self):
        self.start_server("serve")
        if not HAS_SESSION:
            self.request("/session", expected_status=404).read()
            return

        first = self.request("/session")
        self.assertEqual(first.read(), b"visits=1")
        cookies = SimpleCookie()
        for name, value in first.getheaders():
            if name.lower() == "set-cookie":
                cookies.load(value)
        self.assertIn("smoke_session", cookies)
        session = cookies["smoke_session"].value

        second = self.request("/session", {"Cookie": f"smoke_session={session}"})
        self.assertEqual(second.read(), b"visits=2")
        self.assertEqual(self.request("/session").read(), b"visits=1")

    def test_implicit_serve_with_wildcard_listener(self):
        self.start_server("--port", "0", address="0.0.0.0:8080")
        self.assertEqual(self.request("/health").read(), b"ok")

    def test_serve_help_describes_volo(self):
        result = subprocess.run(
            [BINARY, "serve", "--help"],
            capture_output=True,
            timeout=8,
            check=True,
        )
        self.assertIn(b"Volo-HTTP", result.stdout)
        self.assertIn(b"--port", result.stdout)

    @unittest.skipUnless(os.name == "posix", "requires Unix SIGTERM")
    def test_stream_arrives_incrementally_and_drains_on_sigterm(self):
        self.start_server("-v", "serve", "--port", "0")
        start = time.monotonic()
        response = self.request("/stream", {"Connection": "close"})
        self.assertEqual(response.readline(), b"first\n")
        self.assertLess(time.monotonic() - start, 2.5, "first chunk was buffered")

        self.server.send_signal(signal.SIGTERM)
        self.assertEqual(response.read(), b"last\n")
        self.assertEqual(self.server.wait(timeout=8), 0)
        with self.assertRaises(ConnectionRefusedError):
            self.request("/stream")


if __name__ == "__main__":
    unittest.main(verbosity=2)

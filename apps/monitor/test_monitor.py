"""Offline checks. No shared services or outbound notifications."""
import hashlib
import json
import os
import sqlite3
import subprocess
import sys
import time
import secrets
import socket
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest.mock import patch

from wearbase_monitor import Monitor, LocalApi, Store, secret, probe_dependency, resources, unit_status, Sampler


class Loopback(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_GET(self):
        if self.headers.get("Host") != getattr(self.server, "required_host", self.headers.get("Host")):
            self.send_error(400)
            return
        if self.path == "/api/version" and self.server.up:
            self.send_response(200)
            self.end_headers()
            self.wfile.write(getattr(self.server, "version", b"release-a"))
            return
        self.send_response(200 if self.server.up and self.path == "/health" else 503)
        self.end_headers()
        self.wfile.write(b"ok")

    def do_POST(self):
        if self.headers.get("Host") != getattr(self.server, "required_host", self.headers.get("Host")):
            self.send_error(400)
            return
        token = self.headers.get("X-Monitor-Token", "")
        if hashlib.sha256(token.encode()).digest() != self.server.digest:
            self.send_error(401)
            return
        if not self.server.up:
            self.send_error(503)
            return
        if not self.path.startswith("/api/v1/monitor/"):
            self.send_error(404)
            return
        route = self.path.split("/")[-1]
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        self.server.received.append((route, body))
        data = getattr(self.server, "receipt", {"ok": True})
        self.send_response(200)
        self.end_headers()
        self.wfile.write(json.dumps(data).encode())


class MonitorTest(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        token = secrets.token_hex(32)
        self.api = ThreadingHTTPServer(("127.0.0.1", 0), Loopback)
        self.api.digest = hashlib.sha256(token.encode()).digest()
        self.api.up = True
        self.api.received = []
        threading.Thread(target=self.api.serve_forever, args=(0.03,), daemon=True).start()
        self.addCleanup(self.api.server_close)
        self.addCleanup(self.api.shutdown)
        self.token = token
        self.client = LocalApi(self.api.server_port, token)
        self.store = Store(self.root / "queue.db")
        self.monitor = Monitor(self.store, self.client)

    def test_required_host_keeps_transport_on_loopback(self):
        self.api.required_host = "admin.example.test"
        self.assertFalse(self.client.healthy())
        client = LocalApi(self.api.server_port, self.client.token, host=self.api.required_host)
        self.assertEqual(client.connection().host, "127.0.0.1")
        self.assertTrue(client.healthy())
        self.assertEqual(client.version(), "release-a")
        client.ingest({})
        self.assertEqual(self.api.received, [("ingest", {})])
        for bad in ["https://admin.example.test", "local\r\nX-Forwarded-For: local", "host/path", ""]:
            with self.assertRaises(ValueError):
                LocalApi(self.api.server_port, self.client.token, host=bad)

    def test_offline_outage_and_recovery_replayed_after_restart(self):
        self.api.up = False
        self.monitor.check_server(None)
        self.monitor.check_server(None)
        self.monitor.deliver(100)
        self.assertFalse(self.api.received)
        self.api.up = True
        again = Monitor(Store(self.root / "queue.db"), self.client)
        again.check_server(None)
        again.deliver(101)
        self.assertFalse(self.api.received, "failed ingest must back off before newer events")
        again.deliver(600)
        self.assertEqual([body["category"] for _, body in self.api.received],
                         ["server.down", "server.recovered"])
        self.assertEqual([route for route, _ in self.api.received], ["ingest", "ingest"])

    def test_systemd_restart_crash_and_pressure_dedupe(self):
        self.monitor.check_server(("active", "success", 0, "a"))
        for _ in range(2):
            self.monitor.check_server(("active", "success", 1, "b"))
            self.store.observe("memory", True)
        self.api.up = False
        self.monitor.check_server(("failed", "exit-code", 1, "b"))
        self.api.up = True
        self.monitor.check_server(("active", "success", 2, "c"))
        self.store.observe("memory", False)
        self.monitor.deliver(101)
        events = [body["category"] for _, body in self.api.received]
        self.assertEqual(events, ["server.restart", "resource.memory", "server.crash",
                                  "server.recovered", "resource.recovered"])

    def test_monitor_only_creates_ingest_jobs(self):
        self.store.observe("cpu", True)
        self.store.observe("cpu", False)
        with self.store.transaction() as db:
            self.assertEqual(db.execute("SELECT lane FROM queue ORDER BY seq").fetchall(),
                             [("ingest",), ("ingest",)])

    def test_old_notification_jobs_are_neither_consumed_nor_sent(self):
        legacy = {"event_id": secrets.token_hex(16), "category": "server.down",
                  "summary": "服务不可用 2023-11-14 22:13:20 UTC"}
        old = [("local", json.dumps({"text": "local"})),
               ("remote", json.dumps({"id": legacy["event_id"], "revision": 2, "text": "remote"})),
               ("ack", json.dumps({"id": legacy["event_id"], "revision": 1}))]
        with self.store.transaction() as db:
            db.executemany("INSERT INTO queue(lane,body) VALUES(?, ?)", old)
            db.execute("INSERT INTO queue(lane,body) VALUES('ingest', ?)", (json.dumps(legacy),))
        self.monitor.deliver(100)
        self.assertEqual(self.api.received, [("ingest", legacy)])
        with self.store.transaction() as db:
            self.assertEqual(db.execute("SELECT lane,body FROM queue ORDER BY seq").fetchall(), old)

    def test_offline_events_keep_the_sample_time_and_last_known_version(self):
        self.monitor.check_server(None)
        self.api.up = False
        restarted = Monitor(Store(self.root / "queue.db"), self.client)
        with patch("wearbase_monitor.time.time", return_value=1700000000):
            restarted.check_server(None)
            restarted.store.observe("postgres", True)
        self.api.version = b"release-b"
        self.api.up = True
        with patch("wearbase_monitor.time.time", return_value=1700000600):
            restarted.check_server(None)
        restarted.deliver(1700001200)
        self.assertEqual([(body.get("observed_at"), body.get("version"))
                          for _, body in self.api.received],
                         [(1700000000, "release-a"), (1700000000, "release-a"),
                          (1700000600, "release-b")])

    def test_unknown_version_on_cold_start_changed_instance_or_invalid_version(self):
        self.api.up = False
        self.monitor.check_server(None)
        self.api.up = True
        self.monitor.check_server(("active", "success", 1, "a"))
        self.api.up = False
        self.monitor.check_server(("failed", "exit-code", 2, "b"))
        self.api.up = True
        self.api.version = b"invalid version\n"
        self.monitor.check_server(("active", "success", 3, "c"))
        self.monitor.deliver(100)
        self.assertEqual([body.get("version") for _, body in self.api.received],
                         ["unknown", "release-a", "unknown", "unknown"])

    def test_event_id_reused_after_lost_response(self):
        self.store.observe("redis", True)
        original = self.client.ingest
        def lost(body):
            original(body)
            raise TimeoutError()
        with patch.object(self.client, "ingest", side_effect=lost):
            self.monitor.deliver(100)
        self.monitor.deliver(600)
        self.assertEqual(len(self.api.received), 2)
        self.assertEqual(self.api.received[0], self.api.received[1])
        self.assertRegex(self.api.received[0][1]["event_id"], r"^[0-9a-f]{32}$")

    def test_ingest_requires_a_positive_receipt(self):
        self.store.observe("memory", True)
        for now, invalid in enumerate(({}, {"ok": False}, {"ok": 1}, [], {"ok": True, "padding": "x" * 4096})):
            self.api.receipt = invalid
            self.monitor.deliver(now * 600)
        self.api.receipt = {"ok": True}
        self.monitor.deliver(3000)
        self.monitor.deliver(3600)
        self.assertEqual(len(self.api.received), 6)
        self.assertTrue(all(item == self.api.received[0] for item in self.api.received))

    def test_secret_file_permissions(self):
        file = self.root / "auth"
        file.write_text(secrets.token_hex(32))
        file.chmod(0o644)
        with self.assertRaises(ValueError):
            secret(file)
        file.chmod(0o600)
        self.assertEqual(len(secret(file)), 64)

    def test_systemd_env_not_inherited_and_no_shell(self):
        with patch("wearbase_monitor.subprocess.run") as run:
            run.return_value.stdout = "ActiveState=failed\nResult=signal\nNRestarts=2\nInvocationID=x\n"
            self.assertEqual(unit_status("wearbase.service"), ("failed", "signal", 2, "x"))
            self.assertEqual(run.call_args.kwargs["env"], {"LC_ALL": "C"})
            self.assertFalse(run.call_args.kwargs.get("shell"))
        with self.assertRaises(ValueError):
            unit_status("--version")

    def test_resource_samples(self):
        (self.root / "stat").write_text("cpu  20 0 3 77 0 0 0 0 0 0\n")
        (self.root / "meminfo").write_text("MemTotal: 100 kB\nMemAvailable: 4 kB\n")
        values, first = resources(self.root, self.root, None)
        self.assertNotIn("cpu", values)
        self.assertEqual(values["memory"], 96)
        (self.root / "stat").write_text("cpu  110 0 3 87 0 0 0 0 0 0\n")
        values, _ = resources(self.root, self.root, first)
        self.assertEqual(values["cpu"], 90)

    def test_protocol_probes_detect_incorrect_listener(self):
        for kind, reply, ok in [("postgres", b"S", True), ("postgres", b"X", False),
                                ("postgres", b"N", True), ("postgres", b"SSH-2.0", False),
                                ("redis", b"-NOAUTH truncated", False),
                                ("redis", b"-LOADING dataset\r\n", False),
                                ("redis", b"+PONG\r\n", True), ("redis", b"-NOAUTH required\r\n", True),
                                ("redis", b"HTTP", False)]:
            with socket.socket() as listener:
                listener.bind(("127.0.0.1", 0))
                listener.listen(1)
                def answer():
                    conn, _ = listener.accept()
                    with conn:
                        conn.recv(512)
                        conn.sendall(reply)
                thread = threading.Thread(target=answer, daemon=True)
                thread.start()
                self.assertEqual(probe_dependency(kind, listener.getsockname()[1]), ok)
                thread.join(2)

    def test_independent_dependency_debounce_and_dedupe(self):
        with patch.dict(os.environ, {"WEARBASE_MONITOR_DEPENDENCY_SAMPLES": "2"}, clear=True):
            sampler = Sampler(self.monitor)
        sampler.ports = {"postgres": 1, "redis": 2}
        samples = [(True, True), (False, True), (True, False), (True, False),
                   (False, False), (False, True), (False, True), (True, True), (True, True)]
        with patch("wearbase_monitor.probe_dependency", side_effect=[v for pair in samples for v in pair]):
            for _ in samples:
                sampler.sample_dependencies()
        self.monitor.deliver(100)
        self.assertEqual([body["category"] for _, body in self.api.received],
                         ["redis.down", "postgres.down", "redis.recovered", "postgres.recovered"])

    def test_independent_process_reports_real_loopback_stop_and_recovery(self):
        # Bind the exact port again after observing that the disconnected probe persisted down.
        port = self.api.server_port
        self.api.shutdown()
        self.api.server_close()
        token_file = self.root / "monitor-token"
        token_file.write_text(self.token)
        token_file.chmod(0o600)
        # A stale credential from the old unit must never be read by this process.
        (self.root / "wecom-webhook").mkdir()
        self.root.chmod(0o700)
        process = subprocess.Popen(
            [sys.executable, "-B", str(Path(__file__).with_name("wearbase_monitor.py"))],
            env={"WEARBASE_MONITOR_PORT": str(port), "WEARBASE_MONITOR_INTERVAL": "1",
                 "CREDENTIALS_DIRECTORY": str(self.root), "STATE_DIRECTORY": str(self.root)},
            stdout=subprocess.PIPE, stderr=subprocess.STDOUT)

        def wait_for(check):
            end = time.monotonic() + 10
            while time.monotonic() < end:
                self.assertIsNone(process.poll(), "monitor exited unexpectedly")
                if check():
                    return
                time.sleep(.05)
            self.fail("monitor timeout")

        def persisted():
            path = self.root / "queue.db"
            if not path.exists():
                return False
            try:
                db = sqlite3.connect(path)
                try:
                    return db.execute("SELECT down FROM state WHERE name='server'").fetchone() == (1,)
                finally:
                    db.close()
            except sqlite3.OperationalError:
                return False

        try:
            wait_for(persisted)
            with ThreadingHTTPServer(("127.0.0.1", port), Loopback) as restored:
                restored.digest = self.api.digest
                restored.up = True
                restored.received = []
                threading.Thread(target=restored.serve_forever, args=(.03,), daemon=True).start()
                try:
                    wait_for(lambda: len(restored.received) >= 2)
                    self.assertEqual([body["category"] for route, body in restored.received],
                                     ["server.down", "server.recovered"])
                finally:
                    restored.shutdown()
        finally:
            process.terminate()
            logs = process.communicate(timeout=8)[0]
            self.assertFalse(self.token.encode() in logs)
        self.assertEqual(process.returncode, 0)

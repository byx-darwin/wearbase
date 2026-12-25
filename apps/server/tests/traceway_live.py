"""OTLP and native readback against a new, disposable Traceway DuckDB on loopback."""
import http.client
import json
import os
import secrets
import subprocess
import time
import unittest

import agent_ops
import pg_concurrency as pg
from agent_socket import AgentSocket, METRICS_PATH

IMAGE = "ghcr.io/tracewayapp/traceway@sha256:ef97ba1164b453951a15e33f1e5c85cb061b7d5d21549bc02c7d58d000ddd675"


def docker(*args, **kwargs):
    return subprocess.check_output(["docker", *args], text=True, **kwargs).strip()


def disposable_traceway(case):
    container = docker("run", "-d", "--rm", "--pull=never", "-p", "127.0.0.1::80",
                       "-e", "JWT_SECRET", "-e", "DUCKDB_MEMORY_LIMIT=512MB", IMAGE,
                       env={**os.environ, "JWT_SECRET": secrets.token_hex(32)})
    case.addCleanup(docker, "stop", container)
    addr, port = docker("port", container, "80/tcp").rsplit(":", 1)
    case.assertEqual(addr, "127.0.0.1")
    body = dict(name="Local Test", email="local@example.test",
                password=secrets.token_hex(20) + "Ab!", organizationName="Local metrics",
                projectName="WearBase", framework="custom", timezone="UTC")
    for _ in range(60):
        conn = http.client.HTTPConnection(addr, int(port), timeout=4)
        try:
            conn.request("POST", "/api/register", json.dumps(body), {"Content-Type": "application/json"})
            res = conn.getresponse()
            if res.status in (200, 201):
                data = json.loads(res.read())
                break
        except (ConnectionError, http.client.HTTPException):
            pass
        finally:
            conn.close()
        time.sleep(0.5)
    else:
        case.fail("Isolated Traceway did not become ready")
    return addr, int(port), data


class TracewayLive(agent_ops.IncidentTest):
    def settings(self):
        addr, port, data = disposable_traceway(self)
        self.metrics_token = secrets.token_hex(32)
        return dict(WEARBASE_TRACEWAY_URL=f"http://{addr}:{port}", WEARBASE_DEPENDENCY_METRICS="true",
                    WEARBASE_METRICS_TOKEN_SHA256=agent_ops.digest(self.metrics_token),
                    WEARBASE_TRACEWAY_PROJECT_ID=data["project"]["id"],
                    WEARBASE_TRACEWAY_READ_TOKEN=data["token"],
                    WEARBASE_TRACEWAY_WRITE_TOKEN=data["project"]["token"],
                    OTEL_METRIC_EXPORT_INTERVAL="500")

    def query(self, audience, scope="summary", **params):
        self.ws.send("metrics_query", request_id="live", scope=scope, audience=audience, **params)
        result = self.ws.receive()
        self.assertEqual(result["kind"], "metrics_result", result.get("code"))
        return result["items"]

    def test_metrics(self):
        self.connect()
        for _ in range(2):
            res, _ = pg.http_request("GET", "/api/admin/v1/session", address=self.address)
            self.assertEqual(res.status, 401)
        time.sleep(10)
        for kind, rate in [("postgres", "commits_per_second"), ("redis", "commands_per_second")]:
            # Histograms and counters can arrive in different export batches.
            deadline = time.monotonic() + 35
            while True:
                [row] = self.query(kind)
                if row[rate] is not None or time.monotonic() >= deadline:
                    break
                time.sleep(2)
            print(kind, row, flush=True)
            self.assertGreaterEqual(row["probes"], 2)
            self.assertEqual(row["failures"], 0)
            self.assertGreater(row["connections_avg"], 0)
            self.assertGreaterEqual(row["p99_ms"], row["p95_ms"])
            self.assertGreater(row["avg_ms"], 0)
            self.assertGreater(row[rate], 0)
        from pathlib import Path
        subprocess.run(["node", "test/replay.js"], check=True, timeout=30,
            cwd=Path(__file__).resolve().parents[2] / "dsh-agent",
            env={key: os.environ[key] for key in ("HOME", "PATH", "TMPDIR") if key in os.environ} | {
                "WEARBASE_AGENT_URL": f"ws://127.0.0.1:{self.address[1]}/api/v1/agent/stream",
                "WEARBASE_AGENT_TOKEN": self.token, "WEARBASE_REPLAY_DEPENDENCIES": "1"})
        self.connect()
        [admin] = self.query("admin")
        self.assertEqual(admin["requests"], 2)
        self.assertEqual(admin["errors_4xx"], 2)
        [single] = self.query("admin", "endpoint", endpoint="AuthService/GetSession")
        self.assertEqual(single["requests"], 2)
        [empty] = self.query("business")
        self.assertEqual(empty["requests"], 0)
        self.assertIsNone(empty["p95_ms"])
        reader = AgentSocket(self, self.metrics_token, path=METRICS_PATH)
        reader.send("metrics_query", request_id="direct", scope="summary", audience="admin")
        result = reader.receive()
        self.assertEqual((result["kind"], result["request_id"], result["items"][0]["requests"]),
                         ("metrics_result", "direct", 2))
        self.post("ingest", dict(event_id=secrets.token_hex(16), category="server.down", summary="offline"))
        key = self.ws.receive()["event_id"]
        reader.send("ack", event_id=key)
        self.assertEqual(reader.receive()["code"], "invalid_query")
        self.assertEqual(pg.fetch(self.db.dsn, "SELECT acknowledged FROM wearbase_incidents"), "f")
        self.reply("ack", key)
        self.reply("result", key, result_json=json.dumps({"diagnosis": "checked"}))


if __name__ == "__main__":
    unittest.main(argv=["traceway_live", "TracewayLive.test_metrics"])

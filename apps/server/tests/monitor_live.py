"""Loopback Rust + isolated PostgreSQL/Redis + Python daemon. Never uses real webhooks."""
import json
import os
import re
import socket
import sqlite3
import subprocess
import sys
import tempfile
import time
import unittest
from contextlib import ExitStack, closing, contextmanager
from pathlib import Path
from urllib.parse import urlsplit

import agent_ops
import pg_concurrency as pg

MONITOR = Path(__file__).resolve().parents[2] / "monitor"
sys.path.insert(0, str(MONITOR))
from wearbase_monitor import LocalApi, Monitor, Sampler, Store, probe_dependency


def docker(*args):
    return subprocess.run(["docker", *args], text=True, capture_output=True, check=True,
                          timeout=30).stdout.strip()


@contextmanager
def dependency_targets(sampler):
    """Toggle probes only. Never stop the SQL or Redis instances used by the fixture."""
    with ExitStack() as stack:
        if os.environ.get("WEARBASE_TEST_MONITOR_DOCKER") != "1":
            sampler.ports = {"postgres": urlsplit(pg.ADMIN_URL).port,
                             "redis": urlsplit(pg.local_redis()).port}
            blocked = stack.enter_context(socket.socket())
            blocked.bind(("127.0.0.1", 0))  # Reserve this ephemeral port without listening.
            @contextmanager
            def interrupt():
                valid = sampler.ports
                sampler.ports = {kind: blocked.getsockname()[1] for kind in valid}
                try:
                    yield
                finally:
                    sampler.ports = valid
            yield interrupt
            return
        endpoint = docker("context", "inspect", "--format", "{{.Endpoints.docker.Host}}")
        if not endpoint.startswith("unix:///") or not os.environ.get("DOCKER_HOST", endpoint).startswith("unix:///"):
            raise RuntimeError("a local Docker socket is required")
        instances = {}
        sampler.ports = {}
        for kind, port, image, command in (
            ("postgres", 5432, "postgres:15-alpine",
             ["sh", "-ec", 'export POSTGRES_PASSWORD="$(head -c 32 /dev/urandom | base64)"\n'
                           'exec docker-entrypoint.sh postgres']),
            ("redis", 6379, "redis:7-alpine", ["redis-server", "--save", "", "--appendonly", "no"]),
        ):
            # Only touch newly created, local, disposable containers by their full ID.
            cid = docker("run", "--pull=never", "--rm", "-d", "-p", f"127.0.0.1::{port}",
                         image, *command)
            if not re.fullmatch("[0-9a-f]{64}", cid):
                raise RuntimeError("invalid temporary container ID")
            stack.callback(docker, "rm", "-f", cid)
            instances[kind] = cid
            host, mapped = docker("port", cid, f"{port}/tcp").rsplit(":", 1)
            if host != "127.0.0.1":
                raise RuntimeError("expected loopback binding")
            sampler.ports[kind] = int(mapped)
            until = time.monotonic() + 20
            while not probe_dependency(kind, int(mapped)):
                if time.monotonic() >= until:
                    raise RuntimeError("temporary dependency not ready")
                time.sleep(.2)

        @contextmanager
        def pause():
            with ExitStack() as cleanup:
                for cid in instances.values():
                    docker("pause", cid)
                    cleanup.callback(docker, "unpause", cid)
                yield
        yield pause


class MonitorLive(agent_ops.IncidentTest):
    def settings(self):
        return {**super().settings(), "APP_VERSION": "release-a"}

    def setUp(self):
        if pg.ARG_BINARY and pg.ENV_BINARY and pg.BINARY != Path(pg.ENV_BINARY).resolve():
            self.fail("Conflicting candidate paths")
        self.assertIsNone(pg._candidate_binary_problem())
        self.assertEqual(urlsplit(pg.ADMIN_URL).hostname, "127.0.0.1")
        self.assertEqual(urlsplit(pg.local_redis()).hostname, "127.0.0.1")
        print("Monitor live candidate", pg.BINARY, pg.binary_digest(pg.BINARY), flush=True)
        super().setUp()
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.root.chmod(0o700)
        self.queue = self.root / "queue.db"
        credential = self.root / "monitor-token"
        credential.write_text(self.monitor)
        credential.chmod(0o600)

    @contextmanager
    def daemon(self):
        env = {
            "STATE_DIRECTORY": str(self.root), "CREDENTIALS_DIRECTORY": str(self.root),
            "WEARBASE_MONITOR_PORT": str(self.address[1]), "WEARBASE_MONITOR_INTERVAL": "1",
            "WEARBASE_MONITOR_DISK_PERCENT": "100", "WEARBASE_MONITOR_MEMORY_PERCENT": "100",
            "WEARBASE_MONITOR_CPU_PERCENT": "100",
            "WEARBASE_MONITOR_REDIS_PORT": str(urlsplit(pg.local_redis()).port),
            "WEARBASE_MONITOR_POSTGRES_PORT": str(urlsplit(pg.ADMIN_URL).port),
        }
        child = subprocess.Popen(
            [sys.executable, "-I", "-B", MONITOR / "wearbase_monitor.py"],
            env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
        try:
            yield child
        finally:
            child.terminate()
            logs = child.communicate(timeout=12)[0]
            self.assertFalse(self.monitor.encode() in logs)
            self.assertEqual(child.returncode, 0)

    def wait_for_sample(self, child, down, pending):
        deadline = time.monotonic() + 15
        while time.monotonic() < deadline:
            self.assertIsNone(child.poll(), "monitor stopped")
            if self.queue.exists():
                try:
                    with closing(sqlite3.connect(self.queue)) as db:
                        states = dict(db.execute("SELECT name,down FROM state"))
                        count = db.execute("SELECT COUNT(*) FROM queue WHERE lane='ingest'").fetchone()[0]
                    if (states.get("server") == down and count == pending
                            and states.get("postgres") == 0 and states.get("redis") == 0):
                        return
                except sqlite3.OperationalError:
                    pass
            time.sleep(.1)
        self.fail("Timed out waiting for persisted monitor state")

    def test_dependency_replay_to_notification_and_diagnosis_sockets(self):
        api = LocalApi(self.address[1], self.monitor)
        monitor = Monitor(Store(self.queue), api)
        sampler = Sampler(monitor)
        sampler.required = 1
        with dependency_targets(sampler) as interrupt:
            ports = sampler.ports.copy()
            sampler.sample_dependencies()
            self.assertEqual(pg.fetch(self.db.dsn, "SELECT count(*) FROM wearbase_incidents"), "0")
            with interrupt():
                sampler.sample_dependencies()
                sampler.sample_dependencies()
                # While ingest is unavailable, persist changes once and keep the original IDs.
                with socket.socket() as blocked:
                    blocked.bind(("127.0.0.1", 0))
                    monitor.api = LocalApi(blocked.getsockname()[1], self.monitor)
                    monitor.deliver(10)
                with closing(sqlite3.connect(self.queue)) as db:
                    items = [json.loads(row[0]) for row in db.execute(
                        "SELECT body FROM queue WHERE lane='ingest' ORDER BY seq")]
                self.assertEqual([item["category"] for item in items], ["postgres.down", "redis.down"])
                ids = {item["category"]: item["event_id"] for item in items}

            # Reopen the original queue before detecting the two recoveries.
            monitor = Monitor(Store(self.queue), api)
            sampler = Sampler(monitor)
            sampler.required = 1
            sampler.ports = ports
            sampler.sample_dependencies()
            sampler.sample_dependencies()
        monitor.deliver(15)
        with closing(sqlite3.connect(self.queue)) as db:
            self.assertEqual(db.execute("SELECT count(*) FROM queue").fetchone(), (0,))
        expected = ["postgres.down", "redis.down", "postgres.recovered", "redis.recovered"]
        # An independent DSH socket sees the pending notifications before any worker claims them.
        notifications = self.notifications()
        notified = []
        for _ in expected:
            item = notifications.receive()
            category = item["category"]
            notified.append(category)
            self.assertEqual(item, dict(kind="notification", category=category, id=item["id"],
                                        revision=1, occurrences=1, status="pending"))
            if category in ids:
                self.assertEqual(item["id"], ids[category])
            ids[category] = item["id"]
            notifications.send("notification_ack", id=item["id"], revision=item["revision"])
        self.assertCountEqual(notified, expected)
        self.connect()
        received = []
        for _ in expected:
            event = self.ws.receive()["event"]
            payload = json.loads(event["payload_json"])
            received.append(payload["category"])
            self.assertEqual(payload["occurrences"], 1)
            self.assertEqual(payload["incident_id"], ids[payload["category"]])
            self.reply("ack", event["event_id"])
            self.reply("result", event["event_id"], result_json=json.dumps({"diagnosis": "checked"}))
        self.assertCountEqual(received, expected)

    def test_monitor_replays_outage_with_original_version_and_event_id(self):
        with self.daemon() as child:
            self.wait_for_sample(child, down=False, pending=0)
            self.process.terminate()
            self.process.wait(timeout=10)
            self.wait_for_sample(child, down=True, pending=1)
        with closing(sqlite3.connect(self.queue)) as db:
            outage = json.loads(db.execute("SELECT body FROM queue WHERE lane='ingest'").fetchone()[0])
            self.assertEqual(outage["version"], "release-a")
            # Legacy queues stored only the human-readable UTC timestamp.
            legacy = {"event_id": "a" * 32, "category": "resource.disk",
                      "summary": "磁盘使用率超限 2023-11-14 22:13:20 UTC"}
            db.execute("INSERT INTO queue(lane,body) VALUES('ingest',?)", (json.dumps(legacy),))
            db.commit()

        # The restarted fixture gets a fresh ephemeral port. Reopen the same durable queue.
        server, self.address = pg.start_server(
            self.db, self.root, WEARBASE_OPS_ENABLED="true", APP_VERSION="release-b",
            WEARBASE_NOTIFY_TOKEN_SHA256=agent_ops.digest(self.notify),
            WEARBASE_AGENT_TOKEN_SHA256=agent_ops.digest(self.token),
            WEARBASE_AGENT_ALLOWED_CIDRS="127.0.0.1/32",
            WEARBASE_MONITOR_TOKEN_SHA256=agent_ops.digest(self.monitor))
        self.addCleanup(server.wait, 10)
        self.addCleanup(server.terminate)
        with self.daemon() as child:
            self.wait_for_sample(child, down=False, pending=0)
        self.assertEqual(pg.fetch(self.db.dsn, """
            SELECT string_agg(category, ',' ORDER BY category)
            FROM wearbase_incidents WHERE category IN ('server.down','server.recovered')
        """), "server.down,server.recovered")
        self.assertEqual(pg.fetch(self.db.dsn, """
            SELECT created_at,version FROM wearbase_incidents WHERE category='server.down'
        """), f"{outage['observed_at']}|release-a")
        self.assertEqual(pg.fetch(self.db.dsn, """
            SELECT version FROM wearbase_incidents WHERE category='server.recovered'
        """), "release-b")
        self.assertEqual(pg.fetch(self.db.dsn, """
            SELECT created_at,version FROM wearbase_incidents WHERE category='resource.disk'
        """), "1700000000|unknown")
        self.assertEqual(pg.fetch(self.db.dsn, """
            SELECT count(*) FROM wearbase_incidents WHERE notify_pending
        """), "3")
        # The oldest event is the legacy row. A missing notification ack must not block diagnosis.
        notifications = self.notifications()
        first = notifications.receive()
        self.assertEqual((first["id"], first["category"]), (legacy["event_id"], "resource.disk"))
        self.connect()
        received = {}
        for _ in range(3):
            incident = self.ws.receive()["event"]
            self.assertEqual(incident["event_type"], "wearbase.incident")
            payload = json.loads(incident["payload_json"])
            received[payload["category"]] = payload["incident_id"]
            self.reply("ack", incident["event_id"])
            self.reply("result", incident["event_id"], result_json=json.dumps({"diagnosis": "checked"}))
        self.assertEqual(received["server.down"], outage["event_id"])
        self.assertEqual(received["resource.disk"], legacy["event_id"])
        self.assertIn("server.recovered", received)
        self.assertEqual(pg.fetch(self.db.dsn, """
            SELECT count(*) FROM wearbase_incidents WHERE status='diagnosed' AND notify_pending
        """), "3")


if __name__ == "__main__":
    unittest.main(argv=["monitor_live", "MonitorLive.test_monitor_replays_outage_with_original_version_and_event_id",
                        "MonitorLive.test_dependency_replay_to_notification_and_diagnosis_sockets"])

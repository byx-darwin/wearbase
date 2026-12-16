"""Process acceptance using the same guarded PostgreSQL fixture as pg_concurrency."""
import hashlib
import http.client
import json
import secrets
import socket
import tempfile
import time
import unittest
from urllib.parse import urlsplit
from pathlib import Path

import pg_concurrency as pg
from agent_socket import AgentSocket


def digest(value):
    return hashlib.sha256(value.encode()).hexdigest()


class IncidentTest(unittest.TestCase):
    def settings(self):
        return {"ENTERPRISE_PROVIDER": "wecom" if self._testMethodName == "test_fault" else "mock"}

    def setUp(self):
        if pg.ARG_BINARY and pg.ENV_BINARY and pg.BINARY != Path(pg.ENV_BINARY).resolve():
            self.fail("Conflicting candidate paths")
        self.assertIsNone(pg._candidate_binary_problem())
        self.assertEqual(urlsplit(pg.ADMIN_URL).hostname, "127.0.0.1")
        self.assertEqual(urlsplit(pg.local_redis()).hostname, "127.0.0.1")
        pg.preflight(pg.ADMIN_URL)
        self.db = pg.IsolatedDatabase.create(pg.ADMIN_URL)
        self.addCleanup(self.db.drop)
        pg.migrate(self.db)
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.logs = [Path(directory.name) / name for name in ("server.log", "stderr.log")]
        self.token = secrets.token_hex(32)
        self.notify = secrets.token_hex(32)
        self.monitor = secrets.token_hex(32)
        process, self.address = pg.start_server(
            self.db, directory.name, WEARBASE_OPS_ENABLED="true",
            **self.settings(),
            WEARBASE_NOTIFY_TOKEN_SHA256=digest(self.notify),
            WEARBASE_AGENT_TOKEN_SHA256=digest(self.token),
            WEARBASE_AGENT_ALLOWED_CIDRS="127.0.0.1/32",
            WEARBASE_MONITOR_TOKEN_SHA256=digest(self.monitor))
        self.process = process
        self.addCleanup(process.wait, 10)
        self.addCleanup(process.terminate)

    def post(self, op, body, expected=200, **headers):
        conn = http.client.HTTPConnection(*self.address, timeout=4)
        self.addCleanup(conn.close)
        conn.request("POST", "/api/v1/monitor/" + op, json.dumps(body), {
            "Content-Type": "application/json", "X-Monitor-Token": self.monitor, **headers})
        res = conn.getresponse()
        self.assertEqual(res.status, expected)
        if expected == 200:
            return json.loads(res.read())

    def reply(self, kind, key, expected="accepted", **fields):
        self.ws.send(kind, event_id=key, **fields)
        self.assertEqual(self.ws.receive()["kind"], expected)

    def connect(self):
        self.ws = AgentSocket(self, self.token)
        ping = self.ws.receive()["event_id"]
        self.reply("ack", ping)
        self.reply("result", ping, result_json='{"ok":true}')

    def test_final_lease_expires_without_an_agent(self):
        key = secrets.token_hex(16)
        self.post("ingest", dict(event_id=key, category="server.down", summary="offline"))
        pg.fetch(self.db.dsn, "UPDATE wearbase_incidents SET attempts=2")
        self.connect()
        self.reply("ack", self.ws.receive()["event_id"])
        self.ws.socket.shutdown(socket.SHUT_RDWR)
        self.ws.socket.close()
        pg.fetch(self.db.dsn, "UPDATE wearbase_incidents SET lease_until=0")
        deadline = time.monotonic() + 10
        while time.monotonic() < deadline:
            result = pg.fetch(self.db.dsn, """
                SELECT status, report, revision, attempts, notify_pending
                FROM wearbase_incidents""")
            if result.startswith("failed|"):
                break
            time.sleep(0.25)
        self.assertEqual(result, "failed|lease_expired|3|3|t")
        self.assert_notifications(key, ["pending", "diagnosing", "failed"])

    def test_claim_error_is_reported_and_polling_recovers(self):
        pg.fetch(self.db.dsn, "ALTER TABLE wearbase_incidents RENAME TO temporarily_unavailable")
        try:
            self.connect()
            deadline = time.monotonic() + 6
            while not any("incident claim failed" in path.read_text() for path in self.logs):
                if time.monotonic() >= deadline:
                    self.fail("missing claim failure warning")
                time.sleep(0.1)
        finally:
            pg.fetch(self.db.dsn, "ALTER TABLE temporarily_unavailable RENAME TO wearbase_incidents")
        self.post("ingest", dict(event_id=secrets.token_hex(16), category="server.down", summary="offline"))
        self.assertEqual(self.ws.receive()["event"]["event_type"], "wearbase.incident")

    def notifications(self):
        return AgentSocket(self, self.notify, path="/api/v1/agent/notifications")

    def assert_notifications(self, key, statuses):
        notifier = self.notifications()
        for revision, status in enumerate(statuses, 1):
            item = notifier.receive()
            self.assertEqual(set(item), {"kind", "id", "status", "revision", "category", "occurrences"})
            self.assertEqual((item["id"], item["revision"], item["status"]), (key, revision, status))
            notifier.send("notification_ack", id=key, revision=revision)
        self.wait_notifications_drained()

    def test_notification_snapshot_survives_count_updates_and_rollback(self):
        key = secrets.token_hex(16)
        self.post("ingest", dict(event_id=key, category="server.down", summary="private"))
        pg.run_psql(self.db.dsn, """
            UPDATE wearbase_incidents SET occurrences=occurrences+1;
            BEGIN;
            UPDATE wearbase_incidents SET revision=revision+1, status='failed';
            ROLLBACK;
        """)
        self.assertEqual(pg.fetch(self.db.dsn, """
            SELECT revision,status,occurrences FROM wearbase_incident_notifications
        """), "1|pending|1")
        self.connect()
        self.ws.receive()
        self.assertEqual(pg.fetch(self.db.dsn, """
            SELECT revision,status,occurrences FROM wearbase_incident_notifications ORDER BY revision
        """), "1|pending|1\n2|diagnosing|2")

    def test_offline_notifier_receives_each_revision_after_rapid_transitions(self):
        key = secrets.token_hex(16)
        self.post("ingest", dict(event_id=key, category="server.down", summary="private"))
        self.connect()
        event = self.ws.receive()["event_id"]
        self.reply("ack", event)
        self.reply("result", event, result_json=json.dumps(dict(diagnosis="private")))
        # The notifier connects only after all three transitions committed.
        notifier = self.notifications()
        first = notifier.receive()
        self.assertEqual(first, dict(kind="notification", id=key, category="server.down",
                                     status="pending", occurrences=1, revision=1))
        notifier.socket.shutdown(socket.SHUT_RDWR)
        notifier.socket.close()
        retry = self.notifications()
        self.assertEqual(retry.receive(), first)
        retry.send("notification_ack", id=key, revision=1)
        self.assertEqual(retry.receive(), {**first, "status": "diagnosing", "revision": 2})
        self.assertEqual(pg.fetch(self.db.dsn, "SELECT notify_pending FROM wearbase_incidents"), "t")
        retry.send("notification_ack", id=key, revision=2)
        self.assertEqual(retry.receive(), {**first, "status": "diagnosed", "revision": 3})
        retry.send("notification_ack", id=key, revision=3)
        self.wait_notifications_drained()

    def wait_notifications_drained(self, timeout=4):
        deadline = time.monotonic() + timeout
        while pg.fetch(self.db.dsn, "SELECT count(*) FROM wearbase_incidents WHERE notify_pending") != "0":
            self.assertLess(time.monotonic(), deadline)
            time.sleep(0.1)
        self.assertEqual(pg.fetch(self.db.dsn, "SELECT count(*) FROM wearbase_incident_notifications"), "0")

    def test_notification_retry_isolated_by_incident(self):
        first, other = sorted([secrets.token_hex(16), secrets.token_hex(16)])
        for key, category in [(first, "server.down"), (other, "redis.down")]:
            self.post("ingest", dict(event_id=key, category=category, summary="private"))
        pg.run_psql(self.db.dsn, f"""
            UPDATE wearbase_incidents SET revision=2, status='diagnosing' WHERE id='{first}';
        """)

        def subscribe():
            return AgentSocket(self, self.notify, path="/api/v1/agent/notifications",
                               **{"X-Notification-Version": "2"})

        client = subscribe()
        self.assertEqual(client.receive()["kind"], "notification_status")
        frame = client.receive()
        self.assertEqual((frame["id"], frame["revision"]), (first, 1))
        client.send("notification_nack", id=first, revision=2)
        self.assertEqual(client.receive(), 4400)
        pg.run_psql(self.db.dsn, """
            UPDATE wearbase_incident_notifications SET queued_at=now()-interval '1 minute';
        """)
        client = subscribe()
        status = client.receive()
        self.assertEqual(status["pending"], 3)
        self.assertGreaterEqual(status["oldestSeconds"], 60)
        self.assertEqual(client.receive(), frame)
        client.send("notification_nack", id=first, revision=1)
        status = client.receive()
        self.assertEqual((status["pending"], status["maxFailures"]), (3, 1))
        self.assertEqual(client.receive()["id"], other)
        # Retry state survives a subscriber handover. Revision 2 must stay behind 1.
        client = subscribe()
        self.assertEqual(client.receive()["maxFailures"], 1)
        self.assertEqual(client.receive()["id"], other)
        pg.run_psql(self.db.dsn, "UPDATE wearbase_incident_notifications SET retry_at=now()")
        client.send("notification_ack", id=other, revision=1)
        for revision in [1, 2]:
            self.assertEqual(client.receive()["pending"], 3 - revision)
            item = client.receive()
            self.assertEqual((item["id"], item["revision"]), (first, revision))
            client.send("notification_ack", id=first, revision=revision)
        self.assertEqual(client.receive(), dict(kind="notification_status", pending=0,
                                                oldestSeconds=0, maxFailures=0))
        self.wait_notifications_drained()

    def test_notification_backoff_requires_v2_and_has_a_ceiling(self):
        key = secrets.token_hex(16)
        self.post("ingest", dict(event_id=key, category="server.down", summary="private"))
        legacy = self.notifications()
        item = legacy.receive()
        legacy.send("notification_nack", id=key, revision=1)
        self.assertEqual(legacy.receive(), 4400)
        client = AgentSocket(self, self.notify, path="/api/v1/agent/notifications",
                             **{"X-Notification-Version": "2"})
        self.assertEqual(client.receive()["maxFailures"], 0)
        self.assertEqual(client.receive(), item)
        for failures, seconds in [(1, 5), (2, 10), (3, 20), (4, 40), (5, 80),
                                  (6, 160), (7, 300), (8, 300)]:
            client.send("notification_nack", id=key, revision=1)
            self.assertEqual(client.receive()["maxFailures"], failures)
            remaining = float(pg.fetch(self.db.dsn, """
                SELECT extract(epoch FROM retry_at - statement_timestamp())
                FROM wearbase_incident_notifications
            """))
            self.assertLessEqual(remaining, seconds)
            self.assertGreater(remaining, seconds - 4)
            if failures < 8:
                pg.run_psql(self.db.dsn, "UPDATE wearbase_incident_notifications SET retry_at=now()")
                self.assertEqual(client.receive()["kind"], "notification_status")
                self.assertEqual(client.receive(), item)

    def test_notifications(self):
        path = "/api/v1/agent/notifications"
        for wrong in (self.token, self.monitor):
            AgentSocket(self, wrong, path=path, status=401)
        AgentSocket(self, self.notify, status=401)
        self.post("notifications", {}, 404)
        self.post("ack", {}, 404)
        key = secrets.token_hex(16)
        self.post("ingest", dict(event_id=key, category="server.down", summary="private fixture"))
        notification = self.notifications()
        first = notification.receive()
        self.assertEqual(first, dict(kind="notification", id=key, category="server.down",
                                     status="pending", occurrences=1, revision=1))
        # Delivery and diagnosis cannot evict or block each other.
        self.connect()
        event = self.ws.receive()["event_id"]
        self.reply("ack", event)
        notification.send("notification_ack", id=key, revision=1)
        later = notification.receive()
        self.assertEqual((later["revision"], later["status"]), (2, "diagnosing"))
        notification.send("notification_ack", id=key, revision=3)
        self.assertEqual(notification.receive(), 4400)
        retry = self.notifications()
        self.assertEqual(retry.receive(), later)
        retry.send("notification_ack", id=key, revision=2)
        self.wait_notifications_drained()
        self.reply("result", event, result_json=json.dumps(dict(diagnosis="checked", base_commit="a"*40, patch="")))
        self.assertEqual(retry.receive()["status"], "diagnosed")

    def test_fault(self):
        # A missing enterprise configuration produces a 503 before contacting any provider.
        res, _ = pg.http_request("POST", "/api/admin/v1/AuthService/StartLogin",
                                 {"purpose": "LOGIN"}, address=self.address)
        self.assertEqual(res.status, 503)
        self.connect()
        event = self.ws.receive()["event"]
        payload = json.loads(event["payload_json"])
        self.assertEqual(payload["category"], "http.5xx")
        self.assertEqual(payload["summary"], "AuthService/StartLogin")
        self.assertEqual(payload["request_id"], res.getheader("X-Request-Id"))
        key = event["event_id"]
        self.reply("ack", key)
        self.reply("failed", key, retryable=True, error_message="not stored")
        self.assertEqual(pg.fetch(self.db.dsn, "SELECT status,report FROM wearbase_incidents"),
                         "pending|diagnosis_failed")
        pg.fetch(self.db.dsn, "UPDATE wearbase_incidents SET next_attempt=0, attempts=2")
        key = self.ws.receive()["event_id"]
        self.reply("ack", key)
        self.reply("failed", key, retryable=True, error_message="base_changed")
        self.assertEqual(pg.fetch(self.db.dsn, "SELECT status,report FROM wearbase_incidents"),
                         "failed|base_changed")
        self.assert_notifications(payload["incident_id"], ["pending", "diagnosing", "pending", "diagnosing", "failed"])

    def test_legacy_approval_is_blocked_before_validation(self):
        self.post("ingest", dict(event_id=secrets.token_hex(16), category="server.down", summary="offline"))
        pg.fetch(self.db.dsn, """UPDATE wearbase_incidents SET status='approved',
            base_commit=repeat('a',40), patch='legacy', reviewer_id='admin'""")
        self.connect()
        deadline = time.monotonic() + 6
        while time.monotonic() < deadline:
            status = pg.fetch(self.db.dsn, "SELECT status, report FROM wearbase_incidents")
            if status.startswith("failed"):
                break
            time.sleep(0.2)
        self.assertEqual(status, "failed|base_changed")
        # A blocked proposal never enters validating, creates a lease or consumes an attempt.
        self.assertEqual(pg.fetch(self.db.dsn, """SELECT revision,attempts,lease_until,event_id
            FROM wearbase_incidents"""), "2|0|0|")

    def test_unknown_version_can_only_return_diagnosis(self):
        self.post("ingest", dict(event_id=secrets.token_hex(16), category="server.down", summary="offline"))
        self.connect()
        event = self.ws.receive()["event_id"]
        self.reply("ack", event)
        result = dict(diagnosis="check", base_commit="a"*40, patch="diff --git a/src/lib.rs b/src/lib.rs\n")
        self.reply("result", event, "error", result_json=json.dumps(result))
        # Older workers sometimes reported their local HEAD even without a patch.
        self.reply("result", event, result_json=json.dumps(dict(diagnosis="check", base_commit="a"*40)))
        self.assertEqual(pg.fetch(self.db.dsn, "SELECT status,diagnosis,base_commit FROM wearbase_incidents"),
                         "diagnosed|check|")

    def test_monitor_to_prepared(self):
        key = secrets.token_hex(16)
        data = dict(event_id=key, category="server.down", summary="offline", version="A"*40)
        self.post("ingest", data, 403, **{"X-Forwarded-For": "127.0.0.1"})
        self.post("ingest", data, 401, **{"X-Monitor-Token": self.token})
        for _ in range(2):
            self.assertTrue(self.post("ingest", data)["ok"])
        self.connect()
        first = self.ws.receive()["event_id"]
        self.reply("ack", first)
        self.ws.socket.close()
        pg.fetch(self.db.dsn, "UPDATE wearbase_incidents SET lease_until=0")
        self.connect()
        event = self.ws.receive()["event"]
        second = event["event_id"]
        self.assertNotEqual(first, second)
        self.assertEqual(event["event_type"], "wearbase.incident")
        self.assertEqual(json.loads(event["payload_json"])["occurrences"], 1)
        self.reply("ack", first, "error")
        patch = "diff --git a/src/lib.rs b/src/lib.rs\n"
        result = json.dumps(dict(diagnosis="check", base_commit="a"*40, patch=patch))
        self.reply("result", second, "error", result_json=result)
        self.reply("ack", second)
        wrong = json.dumps(dict(diagnosis="wrong", base_commit="b"*40, patch=patch))
        self.reply("result", second, "error", result_json=wrong)
        self.assertEqual(pg.fetch(self.db.dsn, "SELECT status FROM wearbase_incidents"), "diagnosing")
        for _ in range(2):
            self.reply("result", second, result_json=result)
        self.reply("result", second, "error", result_json="{}")
        # Review itself is exercised via the authenticated RPC in pg_concurrency.py.
        pg.fetch(self.db.dsn, """UPDATE wearbase_incidents SET status='approved',
            revision=revision+1, notify_pending=true, reviewer_id='admin',
            attempts=0, event_id='', lease_until=0, next_attempt=0""")
        event = self.ws.receive()["event"]
        self.assertEqual(event["event_type"], "wearbase.validate")
        self.assertEqual(json.loads(event["payload_json"])["patch_sha256"], digest(patch))
        self.reply("ack", event["event_id"])
        self.reply("result", event["event_id"], result_json=json.dumps(
            dict(report="pass", mr_title="Fix", mr_body="Tested")))
        self.assertEqual(pg.fetch(self.db.dsn, "SELECT status FROM wearbase_incidents"), "prepared")
        # A reclaimed lease has its own revision. Repeated receipts do not.
        self.assert_notifications(key, ["pending", "diagnosing", "diagnosing", "awaiting_review",
                                        "approved", "validating", "prepared"])


if __name__ == "__main__":
    unittest.main(argv=["agent_ops"])

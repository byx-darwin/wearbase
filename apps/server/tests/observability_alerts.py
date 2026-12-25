"""Run against the same dedicated, disposable PostgreSQL and Redis as pg_concurrency."""

from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import hashlib
import json
import socket
import secrets
import tempfile
from threading import Event, Thread
import time
import unittest

import pg_concurrency as pg
from agent_socket import AgentSocket


class AlertAcceptance(unittest.TestCase):
    def setUp(self):
        self.assertTrue(pg.ADMIN_URL, "dedicated PostgreSQL required")
        self.assertIsNone(pg._candidate_binary_problem())
        self.db = pg.IsolatedDatabase.create(pg.ADMIN_URL)
        self.addCleanup(self.db.drop)
        pg.migrate(self.db)
        self.db.verify_target()
        pg.seed(self.db)
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        process, self.address = pg.start_server(self.db, directory.name)
        self.addCleanup(pg.PgAcceptanceTest.stop_quota_process, process)

    def api(self, method, body=None, status=200, headers=None):
        response, raw = pg.http_request(
            "POST", "/api/admin/v1/ObservabilityService/" + method, body, headers,
            address=self.address,
        )
        reply = pg.envelope(raw)
        self.assertEqual(response.status, status, (method, reply.get("code")))
        return reply.get("data", {}) if status == 200 else reply["code"]

    def confirm(self, query):
        preview = self.api("PreviewAlertRule", query)
        self.assertEqual(preview["state"], "unknown")
        self.assertFalse(preview.get("evaluationEnabled"))
        self.assertTrue(preview.get("confirmationId"))
        return dict(query, confirmationId=preview["confirmationId"])

    def test_should_scope_and_serialize_alert_changes(self):
        rule = dict(name="Request failures", kind="http", audience="all",
                    metric="error_rate_pct", windowMinutes=5, comparator="gt",
                    threshold=1, minSamples=1, triggerWindows=3, recoveryWindows=2)
        self.api("PreviewAlertRule", {"rule": rule}, 401, {"X-CSRF-Token": ""})
        self.api("ListAlertRules", {"limit": 51}, 400)
        self.api("ListAlertEvents", {"limit": 51}, 400)
        self.api("SaveAlertRule", {"rule": rule}, 409)
        confirmed = self.confirm({"rule": rule})
        self.assertEqual(pg.fetch(self.db.dsn, """
            SELECT count(*) FROM admin_confirmations
            WHERE method='ObservabilityService/SaveAlertRule'
            AND session ~ '^[0-9a-f]{64}$' AND token ~ '^[0-9a-f]{64}$';
        """), "1")
        self.assertFalse(self.api("ListAlertRules").get("rules"))
        self.api("SaveAlertRule", dict(confirmed, rule=dict(rule, threshold=2)), 409)
        # Force an audit insert to fail in this disposable database. The change
        # and the consumption of the confirmation must both roll back.
        pg.run_psql(self.db.dsn, """
            ALTER TABLE admin_audit_events ADD CONSTRAINT deny_success
            CHECK (business_code <> 200) NOT VALID;
        """)
        self.api("SaveAlertRule", confirmed, 503)
        self.assertFalse(self.api("ListAlertRules").get("rules"))
        self.assertFalse(self.api("ListAlertEvents").get("events"))
        pg.run_psql(self.db.dsn, "ALTER TABLE admin_audit_events DROP CONSTRAINT deny_success;")
        saved = self.api("SaveAlertRule", confirmed)["rule"]
        self.assertEqual(saved["revision"], 1)
        self.assertEqual(saved["state"], "disabled")
        self.assertFalse(saved.get("enabled"))
        self.api("SaveAlertRule", confirmed, 409)
        self.assertEqual(self.api("ListAlertRules")["rules"], [saved])
        enable = dict(id=saved["id"], expectedRevision=1, enabled=True)
        # Two distinct confirmations for the same revision cannot both apply.
        attempts = [self.confirm(enable), self.confirm(enable)]

        def write(item):
            response, _ = pg.http_request(
                "POST", "/api/admin/v1/ObservabilityService/SetAlertRuleEnabled",
                item, address=self.address,
            )
            return response.status

        with ThreadPoolExecutor(max_workers=2) as workers:
            self.assertEqual(sorted(workers.map(write, attempts)), [200, 409])
        active = self.api("ListAlertRules")["rules"][0]
        self.assertTrue(active["enabled"])
        self.assertEqual(active["revision"], 2)
        self.assertEqual(self.api("PreviewAlertRule", enable, 409), 40902)

        disable = dict(enable, expectedRevision=2, enabled=False)
        pending = self.confirm(disable)
        # Submit on PB after a JSON preview. A confirmation is session and action bound.
        message = pg.message([
            pg.tag_bytes(2, saved["id"].encode()), pg.tag_varint(3, 2),
            pg.tag_bytes(5, pending["confirmationId"].encode()),
        ])
        response, raw = pg.pb_request(
            "/pb/admin/v1/ObservabilityService/SetAlertRuleEnabled", message, address=self.address,
        )
        self.assertEqual(response.status, 200)
        self.assertEqual(pg.first_varint(pg.parse(pg.first_bytes(pg.parse(raw), 3)), 14), 3)
        self.api("SetAlertRuleEnabled", pending, 409)
        edit = dict(rule=dict(rule, id=saved["id"], threshold=4), expectedRevision=3)
        edited = self.api("SaveAlertRule", self.confirm(edit))["rule"]
        self.assertEqual((edited["revision"], edited["threshold"]), (4, 4))
        self.assertFalse(edited.get("enabled"))

        redis = dict(rule=dict(rule, name="Redis", kind="redis", audience="", metric="p95_ms"))
        self.api("SaveAlertRule", self.confirm(redis))
        page = self.api("ListAlertEvents", {"limit": 2})
        self.assertEqual((len(page["events"]), page["nextOffset"]), (2, 2))
        pg.run_psql(self.db.dsn, """
            DELETE FROM role_permissions
            WHERE role_id='admin' AND permission_code='observability:redis:read';
        """)
        self.api("PreviewAlertRule", redis, 403)
        self.assertEqual(self.api("ListAlertRules")["rules"], [edited])
        events = self.api("ListAlertEvents")["events"]
        self.assertEqual([e["state"] for e in events], ["edited", "disabled", "enabled", "created"])
        self.assertEqual({e["delivery"] for e in events}, {"disabled"})
        self.assertEqual({e["ruleId"] for e in events}, {saved["id"]})
        self.assertEqual(pg.fetch(self.db.dsn, """
            SELECT count(*) FROM admin_audit_events WHERE business_code=200
            AND method IN ('AUDIT_METHOD_SAVE_ALERT_RULE', 'AUDIT_METHOD_SET_ALERT_RULE_ENABLED');
        """), "5")
        previewed = self.confirm(dict(enable, expectedRevision=4))
        pg.run_psql(self.db.dsn, """
            DELETE FROM role_permissions
            WHERE role_id='admin' AND permission_code='observability:alerts:manage';
        """)
        self.api("SetAlertRuleEnabled", previewed, 403)
        self.assertEqual(self.api("ListAlertRules")["rules"], [edited])
        pg.run_psql(self.db.dsn, """
            DELETE FROM role_permissions
            WHERE role_id='admin' AND permission_code='observability:alerts:read';
        """)
        self.api("ListAlertRules", status=403)
        self.api("ListAlertEvents", status=403)

    def test_should_allow_disabling_a_retired_rpc_without_allowing_reactivation(self):
        rule = dict(name="Old RPC", kind="http", audience="admin", rpc="IamService/ListUsers",
                    metric="p95_ms", windowMinutes=5, comparator="gt", threshold=5,
                    minSamples=1, triggerWindows=1, recoveryWindows=1)
        # Catalog checks still apply without Traceway credentials.
        self.api("PreviewAlertRule", {"rule": dict(rule, audience="device")}, 400)
        self.api("PreviewAlertRule", {"rule": dict(rule, rpc="RetiredService/Old")}, 400)
        saved = self.api("SaveAlertRule", self.confirm({"rule": rule}))["rule"]
        enable = dict(id=saved["id"], expectedRevision=1, enabled=True)
        self.api("SetAlertRuleEnabled", self.confirm(enable))
        # Simulate an upgrade that removed the endpoint from the route catalog.
        pg.run_psql(self.db.dsn, """
            UPDATE observability_alert_rules
            SET definition=jsonb_set(definition::jsonb, '{rpc}', '"RetiredService/Old"')::text;
        """)
        disable = self.confirm(dict(enable, expectedRevision=2, enabled=False))
        self.api("SetAlertRuleEnabled", disable)
        self.api("PreviewAlertRule", dict(enable, expectedRevision=3), 400)
        current = self.api("ListAlertRules")["rules"][0]
        self.assertEqual((current["rpc"], current["state"]), ("RetiredService/Old", "disabled"))
        self.assertEqual(self.api("ListAlertEvents")["events"][0]["state"], "disabled")

    def test_should_reclaim_expired_lease_once_and_recover_across_restarts(self):
        self.exercise_recovery(False)

    def test_should_deliver_thresholds_in_order_only_after_protocol_negotiation(self):
        self.exercise_recovery(True)

    def exercise_recovery(self, deliver):
        notify = secrets.token_hex(32)
        options = {
            "WEARBASE_OPS_ENABLED": "true",
            "WEARBASE_ALERT_DELIVERY_ENABLED": "true",
            "WEARBASE_NOTIFY_TOKEN_SHA256": hashlib.sha256(notify.encode()).hexdigest(),
            "WEARBASE_AGENT_TOKEN_SHA256": secrets.token_hex(32),
            "WEARBASE_AGENT_ALLOWED_CIDRS": "127.0.0.1/32",
            "WEARBASE_MONITOR_TOKEN_SHA256": secrets.token_hex(32),
        } if deliver else {}
        # This synthetic Traceway listener can only be reached on the loopback interface.
        class Metrics(BaseHTTPRequestHandler):
            failures = 2
            samples = 10
            started = Event()
            release = Event()

            def log_message(self, *args):
                pass

            def do_POST(self):
                request = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                self.started.set()
                self.release.wait(timeout=3)
                values = [10, 0, self.failures, 0.012, 0.014, 0.015, 0.011, self.samples]
                results = [
                    {"name": metric["name"],
                     "unit": "count" if metric["aggregation"] == "count" else "{request}" if metric["aggregation"] == "sum" else "s",
                     "series": {"": [{"timestamp": request["from"], "value": value}]}}
                    for metric, value in zip(request["queries"], values)
                ]
                self.send_response(200)
                self.end_headers()
                self.wfile.write(json.dumps({"results": results}).encode())

        Metrics.release.set()
        server = ThreadingHTTPServer(("127.0.0.1", 0), Metrics)
        self.addCleanup(server.server_close)
        Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.shutdown)
        rule = dict(name="Server failures", kind="http", audience="all",
                    metric="error_rate_pct", windowMinutes=5, comparator="gt",
                    threshold=5, minSamples=2, triggerWindows=1, recoveryWindows=1)
        saved = self.api("SaveAlertRule", self.confirm({"rule": rule}))["rule"]
        enable = dict(id=saved["id"], expectedRevision=1, enabled=True)
        self.api("SetAlertRuleEnabled", self.confirm(enable))
        pg.run_psql(self.db.dsn, """
            UPDATE observability_alert_state SET lease_id='prior-worker',lease_until=1;
        """)

        def start_worker(workers):
            process, _ = pg.start_server(
                self.db, workers.enter_context(tempfile.TemporaryDirectory()),
                WEARBASE_ALERT_EVALUATION_ENABLED="true",
                WEARBASE_TRACEWAY_PROJECT_ID="local",
                WEARBASE_TRACEWAY_URL=f"http://127.0.0.1:{server.server_port}",
                WEARBASE_TRACEWAY_READ_TOKEN=secrets.token_hex(32),
                **options,
            )
            workers.callback(pg.PgAcceptanceTest.stop_quota_process, process)

        def wait_for(state, rule_id):
            deadline = time.monotonic() + 9
            while time.monotonic() < deadline:
                latest = self.api("ListAlertEvents")["events"][0]
                if latest["state"] == state and latest["ruleId"] == rule_id:
                    return
                time.sleep(0.3)
            self.fail(f"expected {state}, got {latest['state']}")

        def observe(state):
            with ExitStack() as workers:
                start_worker(workers)
                start_worker(workers)
                wait_for(state, saved["id"])

        def incomplete_window(firing):
            Metrics.samples = 9
            pg.run_psql(self.db.dsn, "UPDATE observability_alert_state SET last_window=0;")
            with ExitStack() as workers:
                start_worker(workers)
                deadline = time.monotonic() + 9
                while time.monotonic() < deadline:
                    result = pg.fetch(self.db.dsn, """
                        SELECT observation,firing::int,streak,last_value IS NULL
                        FROM observability_alert_state WHERE last_window>0;
                    """)
                    if result:
                        break
                    time.sleep(0.2)
                self.assertEqual(result, f"unknown|{int(firing)}|0|t")
            self.assertEqual(self.api("ListAlertEvents")["events"][0]["state"],
                             "triggered" if firing else "enabled")
            if not firing:
                pg.run_psql(self.db.dsn, "UPDATE observability_alert_state SET last_window=0;")
            Metrics.samples = 10

        if not deliver:
            incomplete_window(False)
        observe("triggered")
        active = self.api("ListAlertRules")["rules"][0]
        self.assertEqual((active["state"], active["lastValue"]), ("firing", 20))
        Metrics.failures = 0
        if not deliver:
            incomplete_window(True)
        # Advance one synthetic minute while no evaluation process is running.
        pg.run_psql(self.db.dsn, """
            UPDATE observability_alert_state SET last_window=last_window-60;
            UPDATE observability_alert_events SET window_end=window_end-60
                WHERE state='triggered';
        """)
        observe("recovered")
        events = self.api("ListAlertEvents")["events"]
        self.assertEqual([e["state"] for e in events], ["recovered", "triggered", "enabled", "created"])
        self.assertEqual([e["value"] for e in events[:2]], [0, 20])
        if deliver:
            self.assertEqual([e["delivery"] for e in events],
                             ["pending", "pending", "disabled", "disabled"])
            self.replay_notifications(options, notify, events)
            return
        self.assertEqual({e["delivery"] for e in events}, {"disabled"})

        # Hold the old revision in the upstream. After the disable commits, a
        # second rule proves that the worker has finished handling the late reply.
        Metrics.failures = 2
        Metrics.started.clear()
        Metrics.release.clear()
        pg.run_psql(self.db.dsn, "UPDATE observability_alert_state SET last_window=0;")
        disable = self.confirm(dict(enable, enabled=False, expectedRevision=2))
        with ExitStack() as workers:
            start_worker(workers)
            workers.callback(Metrics.release.set)
            self.assertTrue(Metrics.started.wait(timeout=6))
            self.api("SetAlertRuleEnabled", disable)
            control = dict(rule, name="Control", windowMinutes=15)
            other = self.api("SaveAlertRule", self.confirm({"rule": control}))["rule"]
            self.api("SetAlertRuleEnabled", self.confirm(dict(enable, id=other["id"])))
            Metrics.release.set()
            wait_for("triggered", other["id"])
        events = self.api("ListAlertEvents")["events"]
        self.assertEqual([e["state"] for e in events if e["ruleId"] == saved["id"]],
                         ["disabled", "recovered", "triggered", "enabled", "created"])
        rules = self.api("ListAlertRules")["rules"]
        self.assertEqual(next(r["state"] for r in rules if r["id"] == saved["id"]), "disabled")


    def replay_notifications(self, options, notify, events):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        process, self.address = pg.start_server(self.db, directory.name, **options)
        self.addCleanup(pg.PgAcceptanceTest.stop_quota_process, process)

        self.assertTrue(self.api("ListAlertEvents").get("deliveryEnabled"))

        def subscribe(version):
            return AgentSocket(self, notify, path="/api/v1/agent/notifications",
                               **{"X-Notification-Version": version})

        def next_frame(ws):
            item = ws.receive()
            while isinstance(item, dict) and item.get("kind") == "notification_status":
                item = ws.receive()
            return item

        def assert_delivery(states):
            deadline = time.monotonic() + 4
            while time.monotonic() < deadline:
                current = [e["delivery"] for e in self.api("ListAlertEvents")["events"][:2]]
                if current == states:
                    return
                time.sleep(0.1)
            self.fail(f"expected {states}, got {current}")

        legacy = subscribe("2")
        self.assertEqual(legacy.receive()["kind"], "notification_status")
        legacy.socket.settimeout(0.3)
        with self.assertRaises(socket.timeout):
            legacy.receive()

        ws = subscribe("3")
        first = next_frame(ws)
        self.assertEqual(first, dict(kind="threshold_notification", id=events[1]["id"],
                                     rule=events[1]["ruleId"], revision=1, status="triggered",
                                     source="http", possible_duplicate=False))
        ws.send("threshold_nack", id=first["id"], revision=first["revision"])
        assert_delivery(["pending", "retrying"])
        self.assertEqual(pg.fetch(self.db.dsn, """
            SELECT count(*) FROM observability_alert_events
            WHERE delivery='retrying' AND retry_at > statement_timestamp();
        """), "1")
        # Make the retry due and disconnect after receipt without acknowledging.
        pg.run_psql(self.db.dsn, """
            UPDATE observability_alert_events SET retry_at=now() WHERE delivery='retrying';
        """)
        self.assertEqual(next_frame(ws), dict(first, revision=2))
        ws.socket.shutdown(socket.SHUT_RDWR)
        ws.socket.close()
        pg.run_psql(self.db.dsn, """
            UPDATE observability_alert_events SET retry_at=now() WHERE delivery='retrying';
        """)
        ws = subscribe("3")
        self.assertEqual(next_frame(ws), dict(first, revision=3, possible_duplicate=True))
        ws.send("threshold_ack", id=first["id"], revision=3)
        second = next_frame(ws)
        self.assertEqual(second, dict(first, status="recovered", id=events[0]["id"]))
        ws.send("threshold_ack", id=second["id"], revision=1)
        assert_delivery(["delivered", "delivered"])


if __name__ == "__main__":
    unittest.main(argv=[__file__])

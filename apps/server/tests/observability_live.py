"""Real admin queries against disposable Traceway and dedicated loopback PG/Redis."""

from datetime import datetime, timedelta, timezone
import hashlib
import json
import os
import re
import subprocess
from pathlib import Path
import secrets
import shutil
import socket
import tempfile
import time
import unittest
from urllib.parse import urlsplit

import pg_concurrency as pg
from agent_socket import AgentSocket, METRICS_PATH
from traceway_live import disposable_traceway
from web_live import WEB, listener, process_environment

SERVICE = "/admin/v1/ObservabilityService/"


def window():
    now = datetime.now(timezone.utc)
    return {"from": (now - timedelta(minutes=5)).isoformat(), "to": now.isoformat()}


class ObservabilityScope(unittest.TestCase):
    def test_scope_rejections_are_audited_after_quota_and_binding(self):
        self.assertIsNone(pg._candidate_binary_problem())
        self.assertEqual(urlsplit(pg.ADMIN_URL).hostname, "127.0.0.1")
        db = pg.IsolatedDatabase.create(pg.ADMIN_URL)
        self.addCleanup(db.drop)
        pg.migrate(db)
        pg.seed(db)
        pg.run_psql(db.dsn, """
            UPDATE user_roles SET role_id='viewer' WHERE user_id='admin';
            INSERT INTO role_permissions (role_id, permission_code) VALUES ('viewer', 'observability:logs:read');
            UPDATE roles SET allowed_rpcs='[]' WHERE id='viewer';
        """)
        with tempfile.TemporaryDirectory() as directory:
            process, address = pg.start_server(db, directory)
            try:
                period = window()
                payload = pg.tag_bytes(1, period["from"].encode()) + pg.tag_bytes(2, period["to"].encode())
                for response, _ in [
                    pg.http_request("POST", "/api" + SERVICE + "ListLogs", period, address=address),
                    pg.pb_request("/pb" + SERVICE + "ListLogs", payload, address=address),
                ]:
                    with self.subTest(protocol=response.getheader("Content-Type")):
                        self.assertEqual(response.status, 403)
                        self.assertIn("no-store", response.getheader("Cache-Control", ""))
                        rid = response.getheader("X-Request-Id")
                        self.assertRegex(rid, r"^[a-fA-F0-9-]{32,36}$")
                        self.assertEqual(pg.fetch(db.dsn, f"""
                            SELECT count(*) FROM admin_audit_events WHERE request_id='{rid}'
                            AND actor_user_id='admin' AND business_code=40302
                            AND method='AUDIT_METHOD_LIST_LOGS'
                            AND (monitor_query->>'rows')::int=0
                            AND (monitor_query->>'from')::bigint IS NOT NULL;
                        """), "1")
                denied, _ = pg.http_request("POST", "/api" + SERVICE + "ListLogs", period,
                                             {"Sec-Fetch-Site": "cross-site"}, address=address)
                self.assertEqual(denied.status, 403)
                self.assertEqual(pg.fetch(db.dsn, "SELECT count(*) FROM admin_audit_events;"), "2")
                pg.run_psql(db.dsn, """UPDATE roles SET allowed_rpcs='["ObservabilityService/ListLogs"]'
                                       WHERE id='viewer';""")
                allowed, raw = pg.pb_request("/pb" + SERVICE + "ListLogs", payload, address=address)
                self.assertEqual(allowed.status, 200)
                self.assertIn(b"not_configured", raw)
                # Both transports debit the same scope. A throttled retry
                # must not append a second rejection to the audit table.
                pg.run_psql(db.dsn, """
                    UPDATE roles SET allowed_rpcs='[]' WHERE id='viewer';
                    INSERT INTO admin_endpoint_limits (endpoint, revision, max_requests, window_seconds)
                    VALUES ('ObservabilityService/ListLogs', 1, 1, 3600);
                """)
                refused, _ = pg.http_request("POST", "/api" + SERVICE + "ListLogs", period, address=address)
                self.assertEqual(refused.status, 403)
                limited, _ = pg.pb_request("/pb" + SERVICE + "ListLogs", payload, address=address)
                self.assertEqual(limited.status, 429)
                self.assertGreater(int(limited.getheader("Retry-After", "0")), 0)
                self.assertIn("no-store", limited.getheader("Cache-Control", ""))
                self.assertEqual(pg.fetch(db.dsn, """
                    SELECT count(*) FROM admin_audit_events WHERE business_code=40302;
                """), "3")
            finally:
                pg.PgAcceptanceTest.stop_quota_process(process)


class ObservabilityLive(unittest.TestCase):
    def setUp(self):
        self.assertIsNone(pg._candidate_binary_problem())
        for url in [pg.ADMIN_URL, pg.local_redis()]:
            self.assertEqual(urlsplit(url).hostname, "127.0.0.1")
        self.db = pg.IsolatedDatabase.create(pg.ADMIN_URL)
        self.addCleanup(self.db.drop)
        pg.migrate(self.db)
        self.db.verify_target()
        pg.seed(self.db)
        host, port, data = disposable_traceway(self)
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.directory = Path(directory.name)
        with socket.socket() as reservation:
            reservation.bind(("127.0.0.1", 0))
            self.port = reservation.getsockname()[1]
        self.addCleanup(setattr, pg, "ORIGIN", pg.ORIGIN)
        pg.ORIGIN = f"http://127.0.0.1:{self.port}"
        self.metrics_token = secrets.token_hex(32)
        process, self.address = pg.start_server(
            self.db, directory.name, RATE_LIMIT_STORE="redis",
            WEARBASE_AGENT_ALLOWED_CIDRS="127.0.0.1/32",
            WEARBASE_METRICS_TOKEN_SHA256=hashlib.sha256(self.metrics_token.encode()).hexdigest(),
            WEARBASE_TRACEWAY_URL=f"http://{host}:{port}",
            WEARBASE_TRACEWAY_PROJECT_ID=data["project"]["id"],
            WEARBASE_TRACEWAY_READ_TOKEN=data["token"],
            WEARBASE_TRACEWAY_WRITE_TOKEN=data["project"]["token"],
            WEARBASE_TRACEWAY_TRACES="true", WEARBASE_TRACEWAY_LOGS="true",
            WEARBASE_ALERT_EVALUATION_ENABLED="true",
            WEARBASE_TRACEWAY_ISOLATED_PROJECT="true", WEARBASE_DEPENDENCY_METRICS="true",
            OTEL_METRIC_EXPORT_INTERVAL="500", OTEL_BSP_SCHEDULE_DELAY="200",
            OTEL_BLRP_SCHEDULE_DELAY="200",
        )
        self.addCleanup(pg.PgAcceptanceTest.stop_quota_process, process)

    def api(self, method, body, status=200, headers=None):
        res, raw = pg.http_request("POST", "/api" + SERVICE + method, body, headers, address=self.address)
        self.assertEqual(res.status, status, (method, res.status, pg.envelope(raw).get("code")))
        self.assertIn("no-store", res.getheader("Cache-Control", ""))
        self.assertRegex(res.getheader("X-Request-Id", ""), r"^[a-fA-F0-9-]{32,36}$")
        self.last_id = res.getheader("X-Request-Id")
        return pg.envelope(raw).get("data", {})

    def browser(self):
        environment = process_environment()
        environment.update(NO_COLOR="1", WEARBASE_ADMIN_API_TARGET="http://%s:%s" % self.address)
        build = self.directory / "dist"
        shutil.copytree(WEB / "dist", build)
        with listener(
            ["node", "node_modules/vite/bin/vite.js", "preview", "--outDir", str(build), "--host", "127.0.0.1",
             "--port", str(self.port), "--strictPort"],
            WEB, environment, self.directory / "preview.log", re.escape(pg.ORIGIN + "/"),
        ):
            browser = process_environment()
            if os.getenv("WEARBASE_MONITOR_CAPTURE") == "1":
                captures = WEB.parents[1] / "target"
                captures.mkdir(exist_ok=True)
                destination = tempfile.mkdtemp(prefix="observability-preview-", dir=captures)
                browser["WEARBASE_MONITOR_CAPTURE"] = "1"
                print("Isolated fixture screenshots:", destination, flush=True)
            else:
                destination = self.directory
            subprocess.run(
                ["node", Path(__file__).resolve().with_name("observability_browser.cjs")],
                input=json.dumps([pg.ORIGIN, pg.ADMIN_TOKEN, pg.ADMIN_CSRF]), text=True,
                env=browser, check=True, cwd=destination,
            )

    def verify_socket_windows(self):
        ws = AgentSocket(self, self.metrics_token, path=METRICS_PATH)
        for kind in ["all", "postgres", "redis"]:
            ws.send("metrics_query", request_id=kind, scope="summary", audience=kind)
            result = ws.receive()
            self.assertEqual(result["kind"], "metrics_result", result.get("code"))
            # Read the identical UTC window. This fresh instance cannot have
            # five minutes of probe coverage, even when every sample succeeded.
            period = {"from": result["from"], "to": result["to"]}
            if kind == "all":
                admin = self.api("GetOverview", period)
                self.assertEqual(result["state"], "ok")
                self.assertAlmostEqual(result["items"][0]["p95_ms"], admin["summary"]["p95Ms"])
            else:
                admin = self.api("GetDependency", dict(period, kind=kind))
                self.assertEqual(result["state"], "partial")
            self.assertEqual(result["state"], admin["state"])
            self.assertEqual(result["items"][0]["requests" if kind == "all" else "probes"],
                             admin["summary"]["count"])

    def verify_threshold(self):
        # Wait for the true, lagged minute boundary. Do not write measurements or
        # timestamps into the database. This server has no notification credential.
        rule = dict(name="Isolated P95", kind="http", audience="all",
                    metric="p95_ms", windowMinutes=5, comparator="gt",
                    threshold=0, minSamples=1, triggerWindows=1, recoveryWindows=1)
        preview = self.api("PreviewAlertRule", {"rule": rule})
        self.assertTrue(preview["evaluationEnabled"])
        self.assertFalse(preview.get("deliveryEnabled"))
        saved = self.api("SaveAlertRule", dict(rule=rule, confirmationId=preview["confirmationId"]))["rule"]
        enable = dict(id=saved["id"], expectedRevision=saved["revision"], enabled=True)
        enable["confirmationId"] = self.api("PreviewAlertRule", enable)["confirmationId"]
        self.api("SetAlertRuleEnabled", enable)
        for _ in range(32):
            events = self.api("ListAlertEvents", {}).get("events", [])
            triggered = [e for e in events if e["ruleId"] == saved["id"] and e["state"] == "triggered"]
            if triggered:
                self.assertEqual(len(triggered), 1)
                self.assertGreater(triggered[0]["value"], 0)
                self.assertEqual(triggered[0]["delivery"], "disabled")
                return
            time.sleep(3)
        self.fail("No threshold transition from actual HTTP telemetry")

    def test_link_admin_rpc_metrics_spans_and_logs(self):
        trace = secrets.token_hex(16)
        response, _ = pg.http_request(
            "POST", "/api/admin/v1/IamService/ListUsers", {},
            {"traceparent": f"00-{trace}-{secrets.token_hex(8)}-01"}, address=self.address,
        )
        self.assertEqual(response.status, 200)
        request_id = response.getheader("X-Request-Id")
        self.assertTrue(request_id)
        self.api("GetOverview", window(), 401, {"Cookie": ""})
        self.api("ListLogs", window(), 401, {"X-CSRF-Token": ""})
        self.api("ListTraces", dict(window(), traceId="invalid"), 400)
        self.api("ListLogs", dict(window(), projectId="untrusted"), 400)
        self.api("GetOverview", dict(window(), url="untrusted"), 400)
        for _ in range(20):
            time.sleep(3)
            period = window()
            logs = self.api("ListLogs", dict(period, requestId=request_id))
            spans = self.api("ListTraces", dict(period, traceId=trace))
            overview = self.api("GetOverview", period)
            if logs.get("logs") and spans.get("spans") and "p50Ms" in overview.get("summary", {}):
                break
        else:
            self.fail("Incomplete ingestion " + str([v["state"] for v in [logs, spans, overview]]))
        for key in ["p50Ms", "p95Ms", "p99Ms", "count", "qps", "errorRatePct"]:
            self.assertIn(key, overview["summary"])
        self.assertTrue(overview["series"])
        self.assertEqual({v["traceId"] for v in logs["logs"]}, {trace})
        span = spans["spans"][0]
        self.assertEqual(span["traceId"], trace)
        by_request = self.api("ListTraces", dict(period, requestId=request_id))
        self.assertEqual(by_request["spans"][0]["spanId"], span["spanId"])
        selected = dict(traceId=trace, rootSpanId=span["spanId"], at=span["at"])
        graph = self.api("GetTrace", selected)
        self.assertTrue({"postgres", "redis"}.issubset({s["kind"] for s in graph["spans"]}))
        self.assertIn(span["spanId"], [s["spanId"] for s in graph["spans"]])
        self.assertEqual({s["requestId"] for s in graph["spans"]}, {request_id})
        self.assertEqual(pg.fetch(self.db.dsn, f"""
            SELECT count(*) FROM admin_audit_events
            WHERE request_id='{self.last_id}' AND business_code=200
              AND actor_user_id='admin' AND (monitor_query->>'rows')::int > 0
              AND (monitor_query->>'durationMs')::int >= 0
              AND (monitor_query->>'from')::bigint = (monitor_query->>'to')::bigint;
        """), "1")
        endpoints = self.api("ListEndpoints", period)
        self.assertEqual(endpoints["state"], "ok")
        ranked = {row["rpc"]: row for row in endpoints["items"]}
        self.assertIn(span["rpc"], ranked)
        detail = self.api("GetEndpoint", dict(period, rpc=span["rpc"]))
        self.assertGreater(detail["summary"]["count"], 0)
        for key in ("count", "p95Ms", "p99Ms"):
            self.assertAlmostEqual(ranked[span["rpc"]][key], detail["summary"][key])
        payload = pg.tag_bytes(1, period["from"].encode()) + pg.tag_bytes(2, period["to"].encode())
        res, raw = pg.pb_request("/pb" + SERVICE + "GetOverview", payload, address=self.address)
        self.assertEqual(res.status, 200)
        self.assertIn("no-store", res.getheader("Cache-Control", ""))
        self.assertEqual(pg.first_str(pg.parse(raw), 1), overview["state"])
        self.assertIsNotNone(pg.first_bytes(pg.parse(raw), 4))
        for kind in ["postgres", "redis"]:
            for _ in range(12):
                dependency = self.api("GetDependency", dict(window(), kind=kind))
                if dependency.get("summary"):
                    break
                time.sleep(2)
            self.assertGreater(dependency["summary"]["count"], 0, kind)
            slow = self.api("ListSlowOperations", dict(window(), kind=kind, minDurationMs=0))
            self.assertTrue(slow.get("spans"), kind)
        self.verify_socket_windows()
        if os.getenv("WEARBASE_MONITOR_BROWSER") == "1":
            self.browser()
            self.assertEqual(pg.fetch(self.db.dsn, """
                SELECT count(*) FROM observability_alert_rules
                WHERE revision=3 AND NOT enabled AND name LIKE 'Browser %';
            """), "3")
            self.assertEqual(pg.fetch(self.db.dsn, """
                SELECT count(*) FROM admin_audit_events WHERE business_code=200
                AND method IN ('AUDIT_METHOD_SAVE_ALERT_RULE','AUDIT_METHOD_SET_ALERT_RULE_ENABLED');
            """), "9")
        self.verify_threshold()
        pg.run_psql(self.db.dsn, """
            DELETE FROM role_permissions WHERE role_id='admin' AND
            permission_code IN ('observability:dashboard:read','observability:logs:read',
                                'observability:postgres:read','observability:redis:read');
        """)
        self.api("GetOverview", period, 403)
        self.api("GetEndpoint", dict(period, audience="all"), 403)
        self.api("ListLogs", period, 403)
        self.assertEqual(pg.fetch(self.db.dsn, f"""
            SELECT count(*) FROM admin_audit_events WHERE request_id='{self.last_id}'
              AND actor_user_id='admin' AND business_code=40302
              AND (monitor_query->>'rows')::int=0;
        """), "1")
        for kind in ["postgres", "redis"]:
            self.api("GetDependency", dict(period, kind=kind), 403)
            self.api("ListSlowOperations", dict(period, kind=kind), 403)
        restricted = self.api("GetTrace", selected)
        self.assertEqual([row["kind"] for row in restricted["spans"]], ["server"])
        res, _ = pg.pb_request("/pb" + SERVICE + "GetOverview", payload, address=self.address)
        self.assertEqual(res.status, 403)


if __name__ == "__main__":
    unittest.main(argv=[__file__])

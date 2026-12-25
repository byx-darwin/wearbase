"""Replay database spans on a disposable PostgreSQL cluster and local Redis."""
import datetime
import secrets
import socket
import sys
import tempfile
import time
import unittest
from concurrent.futures import ThreadPoolExecutor

import pg_concurrency as pg
from pg_concurrency import first_bytes, first_str, first_varint, parse
from traceway_live import disposable_traceway
from traceway_signals import CollectorCase, attributes
from traceway_signals_live import read


class DatabaseCase(CollectorCase):
    def setUp(self):
        self.assertIsNone(pg._candidate_binary_problem())
        self.assertTrue(bool(pg.ADMIN_URL and pg.local_redis()), "requires isolated PostgreSQL and Redis")
        self.database = pg.IsolatedDatabase.create(pg.ADMIN_URL)
        self.addCleanup(self.database.drop)
        pg.migrate(self.database)
        pg.seed(self.database)

    def launch(self, settings, **options):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.server, self.address = pg.start_server(
            self.database, tmp.name, RATE_LIMIT_STORE="redis", RATE_LIMIT_NAMESPACE=self.database.run_id,
            **settings, **options)
        self.addCleanup(self.stop_server)


class DatastoreSignals(DatabaseCase):
    def children(self, spans, trace, request_id):
        matching = [s for s in spans if first_bytes(s, 1).hex() == trace]
        [root] = [s for s in matching if first_varint(s, 6) == 2]
        self.assertEqual(attributes(root, 9)["request.id"], request_id)
        children = [s for s in matching if first_varint(s, 6) == 3]
        self.assertTrue(children, "missing datastore CLIENT spans")
        self.assertEqual(len({first_bytes(s, 2) for s in children}), len(children))
        operations = []
        for child in children:
            self.assertEqual(first_bytes(child, 4), first_bytes(root, 2))
            tags = attributes(child, 9)
            self.assertTrue(set(tags) <= {"db.system.name", "db.operation.name", "request.id", "error.type"})
            self.assertEqual(tags["request.id"], request_id)
            system, operation = tags["db.system.name"], tags["db.operation.name"]
            self.assertEqual(first_str(child, 5), f"{system} {operation}")
            status = first_varint(parse(first_bytes(child, 15) or b""), 3)
            operations.append((system, operation, status == 2))
        return operations

    def test_transactions_redis_and_parallel_requests(self):
        self.launch(self.otlp_settings())
        traces = [secrets.token_hex(16) for _ in range(5)]
        headers = [{"traceparent": f"00-{t}-{secrets.token_hex(8)}-01"} for t in traces]
        endpoint = "IamService/ListUsers"
        rule = {"endpoint": endpoint, "maxRequests": 100, "windowSeconds": 60, "expectedRevision": "0"}
        write, _ = pg.http_request("POST", "/api/admin/v1/RateLimitService/SetRule", rule,
                                   headers[0], address=self.address)
        self.assertEqual(write.status, 200)
        stale, _ = pg.http_request("POST", "/api/admin/v1/RateLimitService/SetRule",
                                   {**rule, "maxRequests": 99}, headers[4], address=self.address)
        self.assertEqual(stale.status, 409)
        self.assertEqual(pg.fetch(self.database.dsn,
                                  "SELECT max_requests FROM admin_endpoint_limits WHERE endpoint='IamService/ListUsers';"),
                         "100")
        with ThreadPoolExecutor(max_workers=2) as pool:
            one = pool.submit(pg.http_request, "POST", "/api/admin/v1/" + endpoint, {}, headers[1],
                              address=self.address)
            two = pool.submit(pg.pb_request, "/pb/admin/v1/" + endpoint, b"", headers[2], address=self.address)
            reads = [one.result()[0], two.result()[0]]
        self.assertEqual([r.status for r in reads], [200, 200])
        self.database.verify_target()
        pg.run_psql(self.database.dsn, "ALTER TABLE admin_sessions RENAME TO unavailable_sessions;")
        denied, _ = pg.http_request("POST", "/api/admin/v1/" + endpoint, {}, headers[3], address=self.address)
        self.assertEqual(denied.status, 503)
        self.stop_server()
        found = self.collect(("traces", "logs"), len(traces))
        for _, data, _ in self.received:
            for secret in (self.database.run_id, pg.ADMIN_CSRF, pg.ADMIN_TOKEN, "rate_limit:v2:",
                           "admin_sessions", "SELECT ", "redis.call", "db.query.text"):
                self.assertFalse(secret.encode() in data, "sensitive database field exported")
        write_ops, json_ops, pb_ops, error_ops, stale_ops = [
            self.children(found["traces"], trace, response.getheader("X-Request-Id"))
            for trace, response in zip(traces, [write, *reads, denied, stale])
        ]
        for op in ("BEGIN", "INSERT", "COMMIT"):
            self.assertIn(("postgresql", op, False), write_ops)
        self.assertIn(("postgresql", "ROLLBACK", False), stale_ops)
        for operations in (json_ops, pb_ops):
            self.assertIn(("postgresql", "SELECT", False), operations)
            self.assertTrue(any(db == "redis" and op in ("EVALSHA", "EVAL") and not error
                                for db, op, error in operations), operations)
        self.assertIn(("postgresql", "SELECT", True), error_ops)

    def test_redis_connection_failure_is_recorded_and_fails_closed(self):
        # Keep a local port reserved but not listening. No shared Redis is modified.
        with socket.socket() as reserved:
            reserved.bind(("127.0.0.1", 0))
            self.launch(self.otlp_settings(), REDIS_URL=f"redis://127.0.0.1:{reserved.getsockname()[1]}/0")
            trace = secrets.token_hex(16)
            response, _ = pg.http_request("POST", "/api/admin/v1/IamService/ListUsers", {},
                {"traceparent": f"00-{trace}-{secrets.token_hex(8)}-01"}, address=self.address)
            self.assertEqual(response.status, 503)
            self.stop_server()
        found = self.collect(("traces", "logs"))
        operations = self.children(found["traces"], trace, response.getheader("X-Request-Id"))
        self.assertTrue(any(db == "redis" and failed for db, _, failed in operations), operations)

    def test_unsampled_requests_do_not_create_orphan_spans(self):
        self.launch(self.otlp_settings())
        trace = secrets.token_hex(16)
        response, _ = pg.http_request("POST", "/api/admin/v1/IamService/ListUsers", {},
            {"traceparent": f"00-{trace}-{secrets.token_hex(8)}-00"}, address=self.address)
        self.assertEqual(response.status, 200)
        self.stop_server()
        found = self.collect(("logs",))
        self.assertEqual(len(found["traces"]), 0)

    def test_login_redis_writes_do_not_export_secrets(self):
        self.launch(self.otlp_settings())
        self.login("admin-code")
        self.stop_server()
        found = self.collect(("traces", "logs"), 4)
        commands = {attributes(s, 9)["db.operation.name"] for s in found["traces"]
                    if attributes(s, 9).get("db.system.name") == "redis"}
        self.assertTrue(commands & {"SETEX", "SET"}, commands)
        self.assertTrue({"GET", "DEL"} <= commands, commands)
        for _, data, _ in self.received:
            for marker in (b"wearbase:short_term:", b"admin-code", b"admin_sessions", b"rate_limit:v2:",
                           b"redis.call", b"totp_bindings", b"db.query.text", b"db.collection.name"):
                self.assertFalse(marker in data, "unexpected login field in OTLP payload")


class DatastoreReadback(DatabaseCase):
    def test_live(self):
        instance = disposable_traceway(self)
        host, port, auth = instance
        self.launch(dict(WEARBASE_TRACEWAY_URL=f"http://{host}:{port}",
                         WEARBASE_TRACEWAY_WRITE_TOKEN=auth["project"]["token"],
                         WEARBASE_TRACEWAY_TRACES="true", OTEL_BSP_SCHEDULE_DELAY="200"))
        trace, parent = secrets.token_hex(16), secrets.token_hex(8)
        now = datetime.datetime.now(datetime.timezone.utc)
        response, _ = pg.http_request("POST", "/api/admin/v1/IamService/ListUsers", {},
            {"traceparent": f"00-{trace}-{parent}-01"}, address=self.address)
        self.assertEqual(response.status, 200)
        for _ in range(8):
            time.sleep(2)
            spans = read(self, instance, now, "GET", "spans/traces/" + trace).get("spans") or []
            roots = [s for s in spans if s["parentSpanId"] == parent and s["traceId"] == trace]
            if not roots:
                continue
            [root] = roots
            self.assertEqual(root["name"], "IamService/ListUsers")
            children = [s for s in spans if s["parentSpanId"] == root["spanId"] and s["traceId"] == trace]
            names = {s["name"] for s in children}
            if "postgresql SELECT" in names and names & {"redis EVALSHA", "redis EVAL"}:
                self.assertEqual(len(children), len(spans) - 1)
                return
        self.fail("Traceway did not return the complete SQL and Redis trace")


if __name__ == "__main__":
    if pg.ARG_BINARY:
        sys.argv.pop(1)
    unittest.main(defaultTest="DatastoreSignals", verbosity=2)

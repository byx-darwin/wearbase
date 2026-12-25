"""Exercise WearBase OTLP/HTTP on loopback without external credentials or an Agent."""

import hashlib
import http.client
import http.server
import json
import secrets
import struct
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from concurrent.futures import ThreadPoolExecutor

import admin_api
from agent_socket import AgentSocket, METRICS_PATH
import pg_concurrency as pg
from pg_concurrency import ARG_BINARY, BINARY, first_bytes, first_str, first_varint, parse, str_fields


def records(payload):
    for resource in str_fields(parse(payload), 1):
        for scope in str_fields(parse(resource), 2):
            for item in str_fields(parse(scope), 2):
                yield parse(item)


def attributes(item, field):
    result = {}
    for raw in str_fields(item, field):
        pair = parse(raw)
        value = parse(first_bytes(pair, 2))
        result[first_str(pair, 1)] = first_str(value, 1, first_varint(value, 3))
    return result


def event_name(log):
    return first_str(parse(first_bytes(log, 5)), 1)


class CollectorCase(admin_api.AdminApiCase):
    def otlp_settings(self, *, traces=True, logs=True, fail=False, delay="100"):
        self.received = []
        self.token = secrets.token_hex(24)
        received, token = self.received, self.token

        class Collector(http.server.BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_POST(self):
                data = self.rfile.read(int(self.headers["Content-Length"]))
                valid = (self.headers.get("Authorization") == "Bearer " + token and
                         self.headers.get_content_type() == "application/x-protobuf")
                received.append((self.path, data, valid))
                self.send_response(503 if fail else 200)
                self.send_header("Content-Type", "application/x-protobuf")
                self.end_headers()

        server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Collector)
        self.addCleanup(server.server_close)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(thread.join, 3)
        self.addCleanup(server.shutdown)
        flags = {}
        if traces is not None:
            flags["WEARBASE_TRACEWAY_TRACES"] = str(traces).lower()
        if logs is not None:
            flags["WEARBASE_TRACEWAY_LOGS"] = str(logs).lower()
        return dict(WEARBASE_TRACEWAY_URL=f"http://127.0.0.1:{server.server_port}",
                    WEARBASE_TRACEWAY_WRITE_TOKEN=token, OTEL_BSP_SCHEDULE_DELAY=delay,
                    OTEL_BLRP_SCHEDULE_DELAY=delay, OTEL_METRIC_EXPORT_INTERVAL="200",
                    RATE_LIMIT="1000", **flags)

    def collect(self, signals, count=1):
        deadline = time.monotonic() + 6
        while True:
            found = {"traces": [], "logs": [], "metrics": []}
            for path, data, valid in self.received.copy():
                self.assertTrue(valid)
                self.assertFalse(b"secret-sentinel" in data or self.token.encode() in data)
                self.assertIn(path, ["/api/otel/v1/" + key for key in found])
                key = path.rsplit("/", 1)[1]
                found[key].extend(list(records(data)) if key != "metrics" else [data])
            if all(len(found[key]) >= (1 if key == "metrics" else count) for key in signals) and (
                    "logs" not in signals or
                    sum(event_name(row) == "http.request.completed" for row in found["logs"]) >= count):
                return found
            if time.monotonic() >= deadline:
                self.fail("OTLP record counts: " + str({k: len(v) for k, v in found.items()}))
            time.sleep(0.05)


class UnconfiguredReadback(admin_api.AdminApiCase):
    def test_should_validate_endpoint_before_checking_reader_configuration(self):
        self.start_server()
        _, cookies = self.login("admin-code")
        headers = {"Cookie": f"wb_session={cookies['wb_session']}",
                   "X-CSRF-Token": cookies["XSRF-TOKEN"], "Origin": "https://admin.example.test"}
        for rpc, audience, expected in [("AuthService/GetSession", "admin", 200),
                                        ("AuthService/GetSession", "device", 400),
                                        ("MissingService/Unknown", "all", 400)]:
            with self.subTest(rpc=rpc, audience=audience):
                body = {"from": "2026-01-01T00:00:00Z", "to": "2026-01-01T00:03:00Z",
                        "rpc": rpc, "audience": audience}
                response, reply = self.request("POST", "/api/admin/v1/ObservabilityService/GetEndpoint",
                                               body, headers)
                self.assertEqual(response.status, expected)
                if expected == 200:
                    self.assertEqual(reply["data"]["state"], "not_configured")


class AdminReadback(admin_api.AdminApiCase):
    """Exercise the admin projection against incomplete loopback search results."""

    def setUp(self):
        owner = self

        class Search(http.server.BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_POST(self):
                body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                self.respond(owner.reply(body))

            def do_GET(self):
                self.respond(owner.details(self.path.split("?")[0]))

            def respond(self, result):
                self.send_response(200)
                self.end_headers()
                self.wfile.write(json.dumps(result).encode())

        server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Search)
        self.addCleanup(server.server_close)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(thread.join, 3)
        self.addCleanup(server.shutdown)
        self.socket_token = secrets.token_hex(32)
        self.start_server(WEARBASE_AGENT_ALLOWED_CIDRS="127.0.0.1/32",
                          WEARBASE_METRICS_TOKEN_SHA256=hashlib.sha256(self.socket_token.encode()).hexdigest(),
                          WEARBASE_TRACEWAY_URL=f"http://127.0.0.1:{server.server_port}",
                          WEARBASE_TRACEWAY_READ_TOKEN=secrets.token_hex(24),
                          WEARBASE_TRACEWAY_PROJECT_ID="local",
                          WEARBASE_TRACEWAY_ISOLATED_PROJECT="true")
        _, cookies = self.login("admin-code")
        self.headers = {"Cookie": f"wb_session={cookies['wb_session']}",
                        "X-CSRF-Token": cookies["XSRF-TOKEN"], "Origin": "https://admin.example.test"}

    def query(self, method, **fields):
        window = {"from": "2026-01-01T00:00:00Z", "to": "2026-01-01T00:03:00Z"}
        response, body = self.request("POST", "/api/admin/v1/ObservabilityService/" + method,
                                      window | fields, self.headers)
        self.assertEqual(response.status, 200)
        return body["data"]

    def test_should_keep_filtered_pages_navigable_and_never_echo_unverified_ids(self):
        span = dict(projectId="local", serviceName="wearbase-server", scopeName="wearbase-server",
                    traceId=secrets.token_hex(16), spanId=secrets.token_hex(8), spanKind=2,
                    startTime="2026-01-01T00:01:00Z", duration=1234, name="AuthService/GetSession")
        rows = [span | {"httpStatus": "200"}, span]
        self.reply = lambda body: {"pagination": {"total": 2},
                                   "data": [rows[body["pagination"]["page"] - 1]]}
        filters = dict(limit=1, requestId=secrets.token_hex(16), status="503")
        first = self.query("ListTraces", **filters)
        self.assertFalse(first.get("spans"))
        self.assertEqual((first["state"], first["nextOffset"]), ("ok", 1))
        row = self.query("ListTraces", offset=1, **filters)["spans"][0]
        self.assertFalse(row.get("httpStatus"))
        self.assertFalse(row.get("requestId"))
        self.reply = lambda body: {"pagination": {"total": 2}, "data": [span | {"projectId": "other"}]}
        page = self.query("ListTraces", limit=1)
        self.assertEqual((page["state"], page["nextOffset"]), ("ok", 1))
        self.assertFalse(page.get("spans"))

    def test_should_bound_search_pages_even_if_upstream_ignores_the_limit(self):
        span = dict(projectId="local", serviceName="wearbase-server", scopeName="wearbase-server",
                    traceId=secrets.token_hex(16), spanId=secrets.token_hex(8), spanKind=2,
                    startTime="2026-01-01T00:01:00Z", duration=1234, name="AuthService/GetSession")
        self.reply = lambda _: {"pagination": {"total": 100002},
                                "data": [span, span | {"spanId": secrets.token_hex(8)}]}
        for offset in (0, 100000):
            with self.subTest(offset=offset):
                page = self.query("ListTraces", limit=1, offset=offset)
                self.assertEqual(len(page["spans"]), 1)
                self.assertEqual(page["state"], "partial")
                self.assertEqual(page.get("nextOffset", 0), 1 if offset == 0 else 0)
        self.reply = lambda _: {"pagination": {"total": 100002}, "data": []}
        page = self.query("ListLogs", limit=1, offset=100000)
        self.assertFalse(page.get("nextOffset"))
        self.assertTrue(page["truncated"])

    def test_should_share_an_inflight_failure_but_not_cache_it(self):
        calls = []
        ready = threading.Barrier(2)

        def unavailable(_):
            calls.append(True)
            time.sleep(0.4)
            return {"invalid": True}

        def read():
            ready.wait(timeout=3)
            res, _ = self.request("POST", "/api/admin/v1/ObservabilityService/GetOverview",
                                  {"from": "2026-01-01T00:00:00Z", "to": "2026-01-01T00:03:00Z"},
                                  self.headers)
            return res.status

        self.reply = unavailable
        with ThreadPoolExecutor(max_workers=2) as pool:
            for expected in (1, 2):
                requests = [pool.submit(read) for _ in range(2)]
                self.assertEqual([r.result() for r in requests], [503, 503])
                self.assertEqual(len(calls), expected)

    def test_probe_coverage_requires_every_complete_interval_even_with_latency(self):
        def metrics(body):
            results = []
            for q in body["queries"]:
                latency = "duration" in q["name"]
                points = [{"timestamp": f"2026-01-01T00:{start+i:02}:00Z",
                           "value": 0.003 if latency else n}
                          for i, n in enumerate([sum(counts)] if body["wholeRange"] else counts) if n]
                empty = q["groupBy"] or "wearbase.failure" in q["tagFilters"]
                results.append(dict(name=q["name"], unit="s" if latency else "",
                                    series={} if empty else {"__all__": points}))
            return dict(results=results)

        self.reply = metrics
        for kind in ["postgres", "redis"]:
            for start, counts, expected in [
                (0, [6]*5, "ok"), (5, [6, 6, 1, 6, 6], "partial"), (10, [1]*5, "partial"),
                (15, [6, 5, 7, 6, 6], "partial"), (20, [6, 6, 6, 6, 0], "stale"),
                (25, [6, 6, 6, 6, 5], "partial"),
            ]:
                with self.subTest(kind=kind, counts=counts):
                    window = {"from": f"2026-01-01T00:{start:02}:00Z", "to": f"2026-01-01T00:{start+5:02}:00Z"}
                    data = self.query("GetDependency", kind=kind, **window)
                    self.assertEqual(data["state"], expected)
                    self.assertEqual(data["summary"]["count"], sum(counts))

    def test_http_sample_counts_must_match_summary_and_each_minute(self):
        rpc = "AuthService/GetSession"

        def metrics(body):
            results = []
            for q in body["queries"]:
                duration = "duration" in q["name"]
                samples = q["aggregation"] == "count"
                values = [5] if body["wholeRange"] else [2, 3]
                if samples:
                    values = ([total] if total is not None else []) if body["wholeRange"] else parts
                if duration and not samples:
                    values = [0.012]*len(values)
                points = [{"timestamp": f"2026-01-01T00:{start+i:02}:00Z", "value": n}
                          for i, n in enumerate(values)]
                results.append(dict(name=q["name"], unit="count" if samples else "s" if duration else "{request}",
                                    series={} if not points or "wearbase.status_class" in q["tagFilters"]
                                    else {rpc if q["groupBy"] else "__all__": points}))
            return dict(results=results)

        self.reply = metrics
        for start, total, parts in [
            (0, 4, [2, 2]), (5, 5, [1, 4]), (10, 5, [2, 3]), (15, 6, [2, 3]),
            (20, None, []), (25, 5, []),
        ]:
            window = {"from": f"2026-01-01T00:{start:02}:00Z", "to": f"2026-01-01T00:{start+5:02}:00Z"}
            for method, fields in [("GetOverview", {}), ("GetEndpoint", {"rpc": rpc}), ("ListEndpoints", {})]:
                with self.subTest(method=method, total=total, parts=parts):
                    data = self.query(method, **fields, **window)
                    complete = total == 5 and (method == "ListEndpoints" or parts == [2, 3])
                    self.assertEqual(data["state"], "ok" if complete else "partial")
                    row = data["items"][0] if method == "ListEndpoints" else data["summary"]
                    self.assertEqual(row["count"], 5)
                    for field in ["avgMs", "p50Ms", "p95Ms", "p99Ms"]:
                        self.assertEqual(row.get(field), 12 if complete else None)
                    if method != "ListEndpoints" and parts != [2, 3]:
                        self.assertIsNone(data["series"][1].get("p95Ms"))

    def test_socket_checks_the_same_windows_and_preserves_catalog_pagination(self):
        import datetime as dt
        rpc = "AuthService/GetSession"

        def metrics(body):
            start = dt.datetime.fromisoformat(body["from"][:19])
            offset = dt.timedelta(minutes=1 if state == "stale" else 4)
            stamp = (start.replace(second=0, microsecond=0) + offset).strftime("%Y-%m-%dT%H:%M:%SZ")
            results = []
            for q in body["queries"]:
                duration = "duration" in q["name"]
                samples = q["aggregation"] == "count"
                dep = "dependency" in q["name"]
                empty = (sample_count == 0 or q["groupBy"] == "wearbase.stat" or
                         {"wearbase.failure", "wearbase.status_class"}.intersection(q["tagFilters"]))
                value = sample_count if samples else 0.012 if duration else 5
                results.append(dict(name=q["name"], unit="count" if samples else "s" if duration else "" if dep else "{request}",
                                    series={} if empty else {rpc if q["groupBy"] else "__all__":
                                                          [{"timestamp": stamp, "value": value}]}))
            return dict(results=results)

        self.reply = metrics
        ws = AgentSocket(self, self.socket_token, path=METRICS_PATH)
        for audience, scope, sample_count, state in [
            ("postgres", "summary", 5, "partial"), ("redis", "summary", 5, "partial"),
            ("admin", "summary", 4, "partial"), ("admin", "endpoint", 4, "partial"),
            ("admin", "by_endpoint", 4, "partial"), ("admin", "summary", 5, "ok"),
            ("admin", "summary", 0, "no_data"), ("postgres", "summary", 0, "no_data"),
            ("redis", "summary", 5, "stale"),
        ]:
            with self.subTest(audience=audience, scope=scope, samples=sample_count):
                ws.send("metrics_query", request_id="quality", audience=audience, scope=scope,
                        **({"endpoint": rpc} if scope == "endpoint" else {}))
                data = ws.receive()
                self.assertEqual(data["kind"], "metrics_result")
                self.assertEqual(data.get("state"), state)
                if state == "no_data":
                    row = data["items"][0]
                    self.assertEqual(row["requests" if audience == "admin" else "probes"], 0)
                    self.assertIsNone(row["error_rate_pct"])
                    self.assertIsNone(row["p95_ms"])
                    continue
                if scope == "by_endpoint":
                    self.assertEqual(data["next_offset"], 25)
                    names = [item["endpoint"] for item in data["items"]]
                    self.assertEqual(names, sorted(names))
                    self.assertIn(rpc, names)
                if audience == "admin":
                    row = next(item for item in data["items"] if item.get("endpoint", rpc) == rpc)
                    self.assertEqual(row["requests"], 5)
                    self.assertEqual(row["p95_ms"], 12 if sample_count == 5 else None)

    def test_should_distinguish_clipped_probe_minutes_from_missing_data(self):
        # Traceway timestamps histograms at minute boundaries. The probe
        # counter has finer timestamps, including samples in the first 23s.
        def metrics(body):
            whole = body["wholeRange"]
            results = []
            for item in body["queries"]:
                latency = "duration" in item["name"]
                if item["groupBy"] or "wearbase.failure" in item["tagFilters"]:
                    values = {}
                elif latency:
                    values = {0: 0.011} if whole else {m: 0.007 for m in timings}
                else:
                    values = {0: total} if whole else counts
                points = [{"timestamp": f"2026-01-01T00:{m:02}:00Z", "value": v} for m, v in values.items()]
                results.append({"name": item["name"], "unit": "s" if latency else "",
                                "series": {"__all__": points} if points else {}})
            return {"results": results}

        self.reply = metrics
        for kind in ["postgres", "redis"]:
            for offset, counts, timings, total, state in [
                (37, {0: 2, 1: 6, 2: 6, 3: 4}, [1, 2, 3], 18, "ok"),
                (5, {0: 5, 1: 6, 2: 7}, [1, 2, 3], 18, "ok"),
                (10, {0: 5, 1: 6, 2: 7}, [1, 2, 3], 18, "partial"),
                (36, {0: 2, 1: 6, 2: 6, 3: 3}, [1, 2, 3], 17, "partial"),
                (38, {0: 2, 1: 6, 2: 6, 3: 4}, [1, 3], 18, "partial"),
                (39, {0: 2, 1: 6, 2: 6, 3: 4}, [1, 2, 3], 19, "partial"),
                (0, {0: 6, 1: 6, 2: 6}, [1, 2], 18, "partial"),
                (40, {0: 2, 1: 6}, [1], 8, "stale"),
            ]:
                with self.subTest(kind=kind, offset=offset):
                    window = {"from": f"2026-01-01T00:00:{offset:02}Z", "to": f"2026-01-01T00:03:{offset:02}Z"}
                    data = self.query("GetDependency", kind=kind, **window)
                    self.assertEqual(data["state"], state)
                    self.assertEqual(data["summary"]["count"], total)
                    self.assertEqual(data["summary"]["p95Ms"], 11)
                    first, *_, tail = data["series"]
                    self.assertEqual(first["at"], window["from"])
                    self.assertEqual(first["count"], counts[0])
                    self.assertIsNone(first.get("avgMs"))
                    if offset == 5:
                        self.assertIsNone(tail.get("count"))
                        self.assertIsNone(tail.get("failureRatePct"))
                        self.assertEqual(tail["avgMs"], 7)
                        payload = (pg.tag_bytes(1, window["from"].encode()) + pg.tag_bytes(2, window["to"].encode())
                                   + pg.tag_bytes(5, kind.encode()))
                        res, raw = pg.pb_request("/pb/admin/v1/ObservabilityService/GetDependency", payload,
                                                self.headers, address=self.address)
                        self.assertEqual(res.status, 200)
                        result = parse(raw)
                        self.assertEqual(first_str(result, 1), state)
                        points = [parse(p) for p in str_fields(result, 5)]
                        self.assertEqual(len(points), len(data["series"]))
                        self.assertIsNone(first_bytes(points[0], 6))  # avg_ms
                        self.assertIsNone(first_bytes(points[-1], 4))  # count
                        self.assertIsNone(first_bytes(points[-1], 14))  # failure_rate_pct

    def test_should_verify_five_minute_probe_edges_without_filling_missing_samples(self):
        # In a rolling window the last counter can arrive before its minute
        # histogram. Also replay a sub-second shift of the ten-second cadence.
        def metrics(body):
            whole = body["wholeRange"]
            check = body["from"] != window["from"]
            if check:
                checks.append(body)
                if case == "bad response":
                    return {"results": []}
            results = []
            for q in body["queries"]:
                latency = "duration" in q["name"]
                if q["groupBy"] or "wearbase.failure" in q["tagFilters"]:
                    values = {}
                elif check:
                    values = {0: 1} if case != "no evidence" else {}
                elif latency:
                    values = {0: 0.011} if whole else {m: 0.007 for m in timings}
                    if case == "partial tail" and not whole and q["aggregation"] == "avg":
                        values[5] = 0.006
                else:
                    values = {0: sum(counts) + int(case == "mismatch")} if whole else dict(enumerate(counts))
                points = [{"timestamp": f"2026-01-01T00:{m:02}:00Z", "value": v} for m, v in values.items()]
                if check and points and case != "wrong time":
                    points[0]["timestamp"] = body["from"]
                results.append({"name": q["name"], "unit": "s" if latency else "",
                                "series": {"__all__": points} if points else {}})
            return {"results": results}

        self.reply = metrics
        for kind in ["postgres", "redis"]:
            for case, offset, counts, timings, state in [
                ("pending", "05", [5, 6, 6, 6, 6, 1], range(1, 5), "ok"),
                ("late", "10", [5, 6, 6, 6, 6, 1], range(1, 5), "partial"),
                ("partial tail", "06", [5, 6, 6, 6, 6, 1], range(1, 5), "partial"),
                ("mismatch", "07", [5, 6, 6, 6, 6, 1], range(1, 5), "partial"),
                ("interior gap", "08", [5, 6, 6, 6, 6, 1], [1, 3, 4], "partial"),
                ("shift", "31.753", [2, 6, 6, 6, 6, 3], range(1, 6), "ok"),
                ("no evidence", "32", [2, 6, 6, 6, 6, 3], range(1, 6), "partial"),
                ("bad response", "33", [2, 6, 6, 6, 6, 3], range(1, 6), "partial"),
                ("lost probe", "34", [3, 5, 6, 6, 6, 3], range(1, 6), "partial"),
                ("two missing", "35", [2, 6, 6, 6, 6, 2], range(1, 6), "partial"),
                ("wrong time", "37", [2, 6, 6, 6, 6, 3], range(1, 6), "partial"),
            ]:
                with self.subTest(kind=kind, case=case):
                    checks = []
                    window = {"from": f"2026-01-01T00:00:{offset}Z", "to": f"2026-01-01T00:05:{offset}Z"}
                    data = self.query("GetDependency", kind=kind, **window)
                    self.assertEqual(data["state"], state)
                    self.assertEqual([p["count"] for p in data["series"]], counts)
                    self.assertEqual(data["summary"]["count"], sum(counts) + int(case == "mismatch"))
                    self.assertEqual(data["summary"]["p95Ms"], 11)
                    if case == "shift":
                        self.assertEqual(len(checks), 1)
                        self.assertEqual(checks[0]["from"], "2026-01-01T00:00:30.753Z")
                        self.assertEqual(checks[0]["to"], "2026-01-01T00:00:31.752999Z")
                        self.assertEqual(len(checks[0]["queries"]), 1)
                    if case == "pending":
                        self.assertFalse(checks)
                        self.assertIsNone(data["series"][-1].get("avgMs"))
                        self.assertIsNone(data["series"][-1].get("p95Ms"))
                        payload = (pg.tag_bytes(1, window["from"].encode()) + pg.tag_bytes(2, window["to"].encode())
                                   + pg.tag_bytes(5, kind.encode()))
                        res, raw = pg.pb_request("/pb/admin/v1/ObservabilityService/GetDependency", payload,
                                                self.headers, address=self.address)
                        self.assertEqual(res.status, 200)
                        self.assertEqual(first_str(parse(raw), 1), "ok")
                        tail = parse(str_fields(parse(raw), 5)[-1])
                        self.assertIsNone(first_bytes(tail, 6))
                        self.assertIsNotNone(first_bytes(tail, 4))

    def test_should_exclude_next_probe_histogram_from_aligned_window(self):
        def metrics(body):
            # Traceway includes a histogram stamped exactly at its upper bound.
            next_minute = body["to"] == "2026-01-01T00:03:00Z"
            results = []
            for q in body["queries"]:
                duration = "duration" in q["name"]
                if body["wholeRange"]:
                    values = [(0.1 if next_minute else 0.002) if duration else 18]
                else:
                    values = [0.002 if duration else 6] * 3
                    if next_minute and duration:
                        values.append(0.1)
                points = [{"timestamp": f"2026-01-01T00:0{i}:00Z", "value": v} for i, v in enumerate(values)]
                empty = q["groupBy"] or "wearbase.failure" in q["tagFilters"]
                results.append({"name": q["name"], "unit": "s" if duration else "",
                                "series": {} if empty else {"__all__": points}})
            return {"results": results}

        self.reply = metrics
        for kind in ["postgres", "redis"]:
            with self.subTest(kind=kind):
                data = self.query("GetDependency", kind=kind)
                self.assertEqual(data["state"], "ok")
                self.assertEqual(data["summary"]["p95Ms"], 2)
                self.assertEqual(len(data["series"]), 3)

    def test_should_keep_full_window_when_histograms_and_counters_straddle_minutes(self):
        # A counter-only first minute and histogram-only tail, as seen on the
        # staging dependency charts. The partial end minutes are both in range.
        def metrics(body):
            result = []
            for item in body["queries"]:
                name = item["name"]
                latency = "duration" in name
                stat = item["groupBy"] == "wearbase.stat"
                whole = body["wholeRange"]
                if latency:
                    minutes, value = [1, 2], 0.011 if whole else 0.007
                elif stat:
                    minutes, value = [1, 2], 4
                elif {"wearbase.failure", "wearbase.status_class"}.intersection(item["tagFilters"]):
                    minutes, value = [], 0
                else:
                    minutes, value = [0, 1], 6 if whole else 3
                if whole and minutes:
                    minutes = [0]
                points = [{"timestamp": f"2026-01-01T00:0{m}:00Z", "value": value} for m in minutes]
                unit = "{request}" if name.startswith("http.") else ""
                if item["aggregation"] == "count":
                    unit, latency = "count", False
                    for point in points:
                        point["value"] = 6 if whole else 3
                result.append({"name": name, "unit": "s" if latency else unit,
                               "series": {"connections" if stat else "__all__": points} if points else {}})
            return {"results": result}

        self.reply = metrics
        for method, fields in [("GetOverview", {}), ("GetEndpoint", {"rpc": "AuthService/GetSession"}),
                               ("GetDependency", {"kind": "postgres"}), ("GetDependency", {"kind": "redis"})]:
            with self.subTest(method=method, fields=fields):
                window = {"from": "2026-01-01T00:00:30Z", "to": "2026-01-01T00:02:05Z"}
                data = self.query(method, **fields, **window)
                self.assertEqual(data["state"], "partial")
                self.assertEqual(data["summary"]["count"], 6)
                self.assertEqual(data["summary"].get("p95Ms"), 11 if "kind" in fields else None)
                first, middle, tail = data["series"]
                self.assertEqual(first["at"], "2026-01-01T00:00:30Z")
                self.assertEqual(first["count"], 3)
                self.assertIsNone(first.get("avgMs"))
                self.assertEqual(middle["count"], 3)
                self.assertEqual(middle["p95Ms"], 7)
                self.assertEqual(tail["at"], "2026-01-01T00:02:00Z")
                self.assertEqual(tail["p95Ms"], 7)
                for key in ("count", "qps", "clientErrors", "serverErrors", "errorRatePct",
                            "failures", "failureRatePct"):
                    self.assertIsNone(tail.get(key), key)
                if "kind" in fields:
                    self.assertEqual(tail["connections"], 4)
                else:
                    self.assertAlmostEqual(first["qps"], 0.1)
                    self.assertAlmostEqual(data["summary"]["qps"], 6 / 95)

    def test_should_recover_only_verified_http_distributions_at_a_clipped_start(self):
        # Six requests over four active minutes. The unaligned read only
        # sees five durations because the first histogram is stamped :00.
        start = "2026-01-01T00:17:00Z"
        calls = []

        def metrics(body):
            calls.append(body)
            aligned = body["from"] == start
            whole = body["wholeRange"]
            counts = {17: 6} if case == "only first" else {17: 1, 25: 2, 28: 1, 31: 2}
            if aligned and case == "failed read":
                return {"invalid": True}
            if aligned and case == "earlier traffic":
                counts[17] += 1
            results = []
            for q in body["queries"]:
                samples = q["aggregation"] == "count"
                duration = "duration" in q["name"]
                values = counts.copy()
                if "wearbase.status_class" in q["tagFilters"]:
                    values = {}
                    if aligned and case == "changed errors" and q["tagFilters"]["wearbase.status_class"] == "5xx":
                        values = {17: 1}
                if duration and not aligned:
                    del values[17]
                    if case == "interior gap":
                        del values[28]
                    if case == "missing percentile" and whole and q["aggregation"] == "p99":
                        values.clear()
                if samples and aligned and case == "minute mismatch" and not whole:
                    values[17], values[25] = 2, 1
                if whole and values:
                    values = {17: sum(values.values()) + int(samples and case == "total mismatch")}
                if duration and not samples:
                    values = {m: (0.016 if aligned else 0.017) if whole else 0.010 for m in values}
                unit = "count" if samples else ("s" if duration else "{request}")
                points = [{"timestamp": f"2026-01-01T00:{m}:00Z", "value": v} for m, v in values.items()]
                results.append({"name": q["name"], "unit": unit, "series": {"__all__": points} if points else {}})
                if samples and aligned and case == "truncated":
                    results[-1]["truncatedGroups"] = True
            return {"results": results}

        self.reply = metrics
        for i, case in enumerate(["ok", "earlier traffic", "minute mismatch", "total mismatch", "interior gap",
                                  "only first", "changed errors", "failed read", "truncated", "missing percentile"]):
            recovered = case in ("ok", "only first")
            window = {"from": f"2026-01-01T00:17:{16+i}Z", "to": f"2026-01-01T00:32:{16+i}Z"}
            for method, fields in [("GetOverview", {}), ("GetEndpoint", {"rpc": "AuthService/GetSession"})]:
                with self.subTest(case=case, method=method):
                    calls.clear()
                    data = self.query(method, **fields, **window)
                    self.assertEqual(data["state"], "ok" if recovered else "partial")
                    self.assertEqual(data["summary"]["count"], 6)
                    self.assertAlmostEqual(data["summary"]["qps"], 6 / 900)
                    self.assertEqual(data["summary"].get("p95Ms"), 16 if recovered else None)
                    first = data["series"][0]
                    self.assertEqual(first["at"], window["from"])
                    self.assertAlmostEqual(first["qps"], (6 if case == "only first" else 1) / (44 - i))
                    self.assertEqual(first.get("avgMs"), 10 if recovered else None)
                    self.assertEqual(data["summary"]["serverErrors"], 0)
                    if case in ("interior gap", "missing percentile"):
                        self.assertEqual(len(calls), 2)
                    for call in calls:
                        for query in call["queries"]:
                            self.assertEqual(query["tagFilters"].get("wearbase.rpc"), fields.get("rpc"))
                    self.assertLessEqual(len(calls), 4)
                    if method == "GetOverview" and case in ("ok", "earlier traffic"):
                        payload = pg.tag_bytes(1, window["from"].encode()) + pg.tag_bytes(2, window["to"].encode())
                        res, raw = pg.pb_request("/pb/admin/v1/ObservabilityService/GetOverview", payload,
                                                self.headers, address=self.address)
                        self.assertEqual(res.status, 200)
                        result = parse(raw)
                        self.assertEqual(first_str(result, 1), data["state"])
                        summary = parse(first_bytes(result, 4))
                        self.assertEqual(first_bytes(summary, 8), struct.pack("<d", 16) if recovered else None)
                        point = parse(first_bytes(result, 5))
                        self.assertEqual(first_bytes(point, 6), struct.pack("<d", 10) if recovered else None)

    def test_should_keep_counted_rpcs_when_rankings_include_histogram_only_groups(self):
        fast, slow = "AuthService/GetSession", "AuthService/CompleteEnterpriseLogin"
        orphan, short = "AuditService/ListIncidents", "AuthService/VerifyTotp"
        stamp = "2026-01-01T00:00:00Z"
        window = {"from": stamp, "to": "2026-01-01T00:05:00Z"}
        calls = []

        def metrics(body):
            calls.append(body)
            # Traceway can already see the last minute's histogram for an
            # RPC even though its first request falls past the window end.
            results = []
            for q in body["queries"]:
                samples = q["aggregation"] == "count"
                duration = "duration" in q["name"]
                if duration:
                    values = {fast: 3, slow: 1, orphan: 1, short: 3} if samples else {
                        fast: 0.007, slow: 0.300, orphan: 0.900, short: 0.500}
                elif "wearbase.status_class" in q["tagFilters"]:
                    values = {}
                else:
                    values = {fast: 3, slow: 1, short: 1}
                results.append(dict(name=q["name"], unit="count" if samples else "s" if duration else "{request}",
                                    series={rpc: [{"timestamp": stamp, "value": n}] for rpc, n in values.items()}))
            return dict(results=results)

        self.reply = metrics
        data = self.query("ListEndpoints", **window)
        self.assertEqual(data["state"], "partial")
        rows = data["items"]
        self.assertEqual([r["rpc"] for r in rows], [slow, fast, short])
        self.assertEqual([r["count"] for r in rows], [1, 3, 1])
        self.assertEqual([r.get("p95Ms") for r in rows], [300, 7, None])
        self.assertAlmostEqual(rows[1]["qps"], 3 / 300)
        page = self.query("ListEndpoints", **window, limit=2)
        self.assertEqual(page["items"], rows[:2])
        self.assertEqual(page["nextOffset"], 2)
        last = self.query("ListEndpoints", **window, limit=2, offset=2)
        self.assertEqual(last["items"], rows[2:])
        self.assertFalse(last.get("nextOffset"))
        filtered = self.query("ListEndpoints", **window, rpc="GetSession")
        self.assertEqual((filtered["state"], filtered["items"]), ("ok", [rows[1]]))
        missing = self.query("ListEndpoints", **window, rpc="ListIncidents")
        self.assertEqual(missing["state"], "partial")
        self.assertFalse(missing.get("items"))

        payload = pg.tag_bytes(1, stamp.encode()) + pg.tag_bytes(2, window["to"].encode())
        res, raw = pg.pb_request("/pb/admin/v1/ObservabilityService/ListEndpoints", payload,
                                 self.headers, address=self.address)
        self.assertEqual(res.status, 200)
        result = parse(raw)
        self.assertEqual(first_str(result, 1), "partial")
        self.assertEqual([first_str(parse(p), 2) for p in str_fields(result, 6)], [slow, fast, short])
        self.assertTrue(all(q["wholeRange"] for q in calls))

        ws = AgentSocket(self, self.socket_token, path=METRICS_PATH)
        ws.send("metrics_query", request_id="rank", audience="admin", scope="by_endpoint")
        data = ws.receive()
        self.assertEqual((data["kind"], data["state"]), ("metrics_result", "partial"))
        self.assertEqual(data["next_offset"], 25)
        items = {i["endpoint"]: i for i in data["items"]}
        self.assertNotIn(orphan, items)
        self.assertEqual(items[fast]["p95_ms"], 7)
        self.assertIsNone(items[short]["p95_ms"])
        ws.send("metrics_query", request_id="next", audience="admin", scope="by_endpoint",
                offset=data["next_offset"])
        self.assertTrue(items.keys().isdisjoint(i["endpoint"] for i in ws.receive()["items"]))

    def test_should_distinguish_missing_ranking_counts_from_invalid_measurements(self):
        rpc = "AuthService/GetSession"
        calls = []

        def metrics(body):
            calls.append(body)
            results = []
            for q in body["queries"]:
                samples = q["aggregation"] == "count"
                duration = "duration" in q["name"]
                status = q["tagFilters"].get("wearbase.status_class")
                if samples:
                    value = None if case == "quantiles only" else 1
                elif duration:
                    value = None if case == "sample count only" else 0.01
                    if case == "inverted" and q["aggregation"] == "p95":
                        value = 0.02
                elif status:
                    value = 1 if case == "error without total" and status == "5xx" else None
                else:
                    value = 0 if case == "explicit zero" else None
                series = {} if value is None else {rpc: [{"timestamp": body["from"], "value": value}]}
                results.append(dict(name=q["name"], unit="count" if samples else "s" if duration else "{request}",
                                    series=series))
            return dict(results=results)

        self.reply = metrics
        for i, case in enumerate(["sample count only", "quantiles only", "explicit zero", "error without total", "inverted"]):
            with self.subTest(case=case):
                calls.clear()
                window = {"from": f"2026-01-01T00:00:1{i}Z", "to": f"2026-01-01T00:05:1{i}Z"}
                res, body = self.request("POST", "/api/admin/v1/ObservabilityService/ListEndpoints",
                                         window, self.headers)
                if case in ("sample count only", "quantiles only"):
                    self.assertEqual(res.status, 200)
                    self.assertEqual(body["data"]["state"], "partial")
                    self.assertFalse(body["data"].get("items"))
                else:
                    self.assertEqual((res.status, body["code"]), (503, 50301))
                self.assertEqual(len(calls), 1)

    def test_should_verify_clipped_rankings_by_rpc_before_sorting_and_paging(self):
        audit, menu, session = "AuditService/ListIncidents", "IamService/ListMenuRules", "AuthService/GetSession"
        stable = "AuthService/CompleteEnterpriseLogin"
        start = "2026-01-01T00:50:00Z"
        calls = []

        def metrics(body):
            calls.append(body)
            wider = body["from"] == start and case != "aligned"
            if wider and case == "failed":
                return {"invalid": True}
            counts = {session: 5, audit: 1, menu: 1}
            timings = {session: (4, 0.01675)}
            if wider or case in ("complete", "short sample"):
                timings = {session: (5, 0.01667), menu: (1, 0.01274), audit: (1, 0.01852)}
            if case == "short sample" and not wider:
                timings[session] = (4, 0.01675)
            counts[stable] = 2
            timings[stable] = (2, 0.200 if wider else 0.005)
            if wider:
                counts["AuthService/StartLogin"] = 1
                timings["AuthService/StartLogin"] = (1, 0.500)
                if case == "outside":
                    counts[audit], timings[audit] = 2, (2, 0.099)
                if case == "wrong samples":
                    timings[audit] = (2, 0.099)
            results = []
            for q in body["queries"]:
                duration = "duration" in q["name"]
                samples = q["aggregation"] == "count"
                status = q["tagFilters"].get("wearbase.status_class")
                if duration:
                    values = {rpc: pair[0 if samples else 1] for rpc, pair in timings.items()}
                elif status:
                    values = {audit: 1} if status == "4xx" and not (wider and case == "errors") else {}
                else:
                    values = counts
                unit = "count" if samples else ("s" if duration else "{request}")
                results.append({"name": q["name"], "unit": unit, "series": {
                    rpc: [{"timestamp": start, "value": value}] for rpc, value in values.items()}})
                if wider and samples and case == "truncated":
                    results[-1]["truncatedGroups"] = True
                if wider and samples and case == "bad unit":
                    results[-1]["unit"] = "s"
            return {"results": results}

        self.reply = metrics
        for i, case in enumerate(["ok", "outside", "wrong samples", "errors", "failed", "truncated",
                                  "complete", "short sample", "aligned", "page", "filtered", "bad unit"]):
            with self.subTest(case=case):
                calls.clear()
                window = {"from": start if case == "aligned" else f"2026-01-01T00:50:{10+i}Z",
                          "to": f"2026-01-01T01:05:{10+i}Z"}
                options = {"limit": 1} if case == "page" else {}
                if case == "filtered":
                    options.update(audience="admin", rpc="List", status="4xx")
                data = self.query("ListEndpoints", **window, **options)
                complete = case in ("ok", "complete", "short sample", "page", "filtered")
                self.assertEqual(data["state"], "ok" if complete else "partial")
                rows = {item["rpc"]: item for item in data["items"]}
                self.assertEqual(set(rows), {audit} if options else {audit, menu, session, stable})
                if not options:
                    self.assertEqual(rows[stable]["p95Ms"], 5)
                self.assertEqual(rows[audit]["count"], 1)
                self.assertEqual(rows[audit]["clientErrors"], 1)
                self.assertEqual(len(calls), 1 if case in ("complete", "aligned") else 2)
                for call in calls:
                    self.assertTrue(call["wholeRange"])
                    self.assertEqual(call["to"], window["to"])
                    self.assertTrue(all(q["groupBy"] == "wearbase.rpc" for q in call["queries"]))
                    self.assertEqual(call["queries"], calls[0]["queries"])
                    if case == "filtered":
                        self.assertTrue(all(q["tagFilters"]["wearbase.scope"] == "admin" for q in call["queries"]))
                if complete:
                    self.assertAlmostEqual(rows[audit]["p95Ms"], 18.52)
                    self.assertAlmostEqual(rows[audit]["qps"], 1 / 900)
                    if not options:
                        self.assertEqual(list(rows), [audit, session, menu, stable])
                        self.assertAlmostEqual(rows[session]["p95Ms"], 16.67)
                        self.assertAlmostEqual(rows[menu]["p95Ms"], 12.74)
                else:
                    self.assertIsNone(rows[audit].get("p95Ms"))
                    if case in ("outside", "wrong samples", "errors"):
                        self.assertAlmostEqual(rows[menu]["p95Ms"], 12.74)
                if case == "page":
                    self.assertEqual(data["nextOffset"], 1)
                    self.assertEqual(self.query("ListEndpoints", **window, offset=1, limit=1)["items"][0]["rpc"],
                                     session)
                if case in ("ok", "outside"):
                    payload = pg.tag_bytes(1, window["from"].encode()) + pg.tag_bytes(2, window["to"].encode())
                    res, raw = pg.pb_request("/pb/admin/v1/ObservabilityService/ListEndpoints", payload,
                                            self.headers, address=self.address)
                    self.assertEqual(res.status, 200)
                    result = parse(raw)
                    self.assertEqual(first_str(result, 1), data["state"])
                    points = [parse(p) for p in str_fields(result, 6)]
                    self.assertEqual([first_str(p, 2) for p in points], list(rows))
                    self.assertEqual(first_bytes(points[0], 8), struct.pack("<d", data["items"][0]["p95Ms"]))

    def test_should_ignore_histogram_exactly_at_exclusive_end(self):
        def metrics(body):
            results = []
            for q in body["queries"]:
                duration = "duration" in q["name"]
                samples = q["aggregation"] == "count"
                points = [{"timestamp": body["from"], "value": 0.002 if duration and not samples else 1}]
                if duration and body["to"] == "2026-01-01T00:03:00Z":
                    if body["wholeRange"]:
                        points[0]["value"] = 99
                    else:
                        points.append({"timestamp": body["to"], "value": 99})
                results.append({"name": q["name"], "unit": "count" if samples else "s" if duration else "{request}",
                                "series": {} if "wearbase.status_class" in q["tagFilters"] else {"": points}})
            return {"results": results}

        self.reply = metrics
        data = self.query("GetOverview")
        self.assertEqual(data["state"], "ok")
        self.assertEqual([p["p95Ms"] for p in data["series"]], [2])
        self.assertEqual(data["summary"]["p95Ms"], 2)

    def test_should_flag_conflicting_error_totals_and_missing_probe_minutes(self):
        def metrics(body):
            dep = "dependency" in body["queries"][0]["name"]
            whole = body["wholeRange"]
            minutes = [0] if whole else [0, 2]
            values = [2 if whole else 1, 0]
            if not dep:
                values.append(0 if whole else 1)
            values.extend([0.01, 0.02, 0.03, 0.005, values[0]])
            return {"results": [
                {"name": item["name"],
                 "unit": "count" if item["aggregation"] == "count" else "s" if "duration" in item["name"] else ("" if dep else "{request}"),
                 "series": {} if item["groupBy"] else {"": [
                     {"timestamp": f"2026-01-01T00:0{minute}:00Z", "value": value}
                     for minute in minutes]}}
                for item, value in zip(body["queries"], values)]}

        self.reply = metrics
        for method, fields in [("GetOverview", {}), ("GetDependency", {"kind": "redis"})]:
            with self.subTest(method=method):
                self.assertEqual(self.query(method, **fields)["state"], "partial")

    def test_should_use_verified_root_attributes_and_only_its_own_children(self):
        trace = secrets.token_hex(16)
        request = secrets.token_hex(16)
        root = dict(projectId="local", serviceName="wearbase-server", scopeName="wearbase-server",
                    traceId=trace, spanId=secrets.token_hex(8), spanKind=2,
                    startTime="2026-01-01T00:01:00Z", duration=1_000_000, name="AuthService/GetSession")
        child = root | dict(spanId=secrets.token_hex(8), spanKind=3, name="postgresql SELECT",
                            parentSpanId=root["spanId"])
        other = root | dict(spanId=secrets.token_hex(8))
        graph = {"spans": [root, child, other,
                           child | dict(spanId=secrets.token_hex(8), parentSpanId=other["spanId"]),
                           child | dict(projectId="elsewhere", spanId=secrets.token_hex(8))],
                 "spanGraphStatus": {"state": "complete"}}
        attrs = {"attributes": {"request.id": request, "wearbase.rpc": root["name"],
                                "http.response.status_code": "503", "raw": "secret-sentinel"}}
        self.details = lambda path: attrs if path.endswith("/attributes") else graph
        query = dict(traceId=trace, at=root["startTime"], rootSpanId=root["spanId"])
        result = self.query("GetTrace", **query)
        self.assertNotIn("secret-sentinel", json.dumps(result))
        self.assertEqual([s["spanId"] for s in result["spans"]], [root["spanId"], child["spanId"]])
        self.assertEqual({s["requestId"] for s in result["spans"]}, {request})
        self.assertEqual(result["spans"][0]["httpStatus"], 503)
        self.assertTrue(result["spans"][0]["failed"])
        self.assertFalse(self.query("GetTrace", requestId=secrets.token_hex(16), **query).get("spans"))


class Signals(CollectorCase):
    def start(self, **options):
        self.start_server(**self.otlp_settings(**options))

    def session(self, parent, pb=False):
        conn = http.client.HTTPConnection(*self.address, timeout=4)
        try:
            path = "/pb/admin/v1/AuthService/GetSession" if pb else "/api/admin/v1/session"
            conn.request("POST" if pb else "GET", path + "?code=secret-sentinel", b"", {
                "traceparent": parent, "tracestate": "demo=secret-sentinel",
                "Cookie": "wb_session=secret-sentinel", "Authorization": "Bearer secret-sentinel",
                "X-Request-Id": "secret-sentinel", "Content-Type": "application/x-protobuf" if pb else "application/json",
            })
            response = conn.getresponse()
            response.read()
            self.assertEqual(response.status, 401)
            return response.getheader("X-Request-Id")
        finally:
            conn.close()

    def test_correlated_json_and_pb(self):
        self.start()
        parents = [(secrets.token_hex(16), secrets.token_hex(8)) for _ in range(4)]
        with ThreadPoolExecutor(max_workers=4) as pool:
            ids = list(pool.map(lambda p: self.session(f"00-{p[0]}-{p[1]}-01", p in parents[2:]), parents))
        self.assertEqual(len(set(ids)), 4)
        found = self.collect(("traces", "logs", "metrics"), 4)
        spans = {first_bytes(s, 1).hex(): s for s in found["traces"]}
        logs = {first_bytes(r, 9).hex(): r for r in found["logs"] if event_name(r) == "http.request.completed"}
        for request_id, (trace, parent) in zip(ids, parents):
            span, log = spans[trace], logs[trace]
            self.assertEqual(first_bytes(span, 4).hex(), parent)
            self.assertEqual(first_varint(span, 6), 2)
            self.assertEqual(first_bytes(log, 10), first_bytes(span, 2))
            for values in (attributes(span, 9), attributes(log, 6)):
                self.assertEqual(values["request.id"], request_id)
                self.assertEqual(values["http.response.status_code"], 401)
                self.assertEqual(values["wearbase.rpc"], "AuthService/GetSession")

    def test_framework_errors_never_use_raw_route_names(self):
        self.start()
        expected = {}
        for prefix in ("/api", "/pb"):
            for method, action, status in (("POST", "secret-sentinel", 404), ("GET", "StartLogin", 405)):
                response, _ = self.request(method, prefix + "/admin/v1/AuthService/" + action)
                self.assertEqual(response.status, status)
                if status == 405:
                    self.assertEqual(response.getheader("Allow"), "POST")
                expected[response.getheader("X-Request-Id")] = status
        self.assertEqual(len(expected), 4)
        found = self.collect(("traces", "logs"), 4)
        for rows, field in [(found["traces"], 9),
                            ([r for r in found["logs"] if event_name(r) == "http.request.completed"], 6)]:
            statuses = {attributes(row, field)["request.id"]: attributes(row, field)["http.response.status_code"]
                        for row in rows}
            self.assertEqual(statuses, expected)

    def test_invalid_parent_starts_new_trace_and_collector_failure_is_nonfatal(self):
        self.start(logs=False, fail=True)
        trace = secrets.token_hex(16)
        self.session(f"00-{trace}-0000000000000000-01")
        found = self.collect(("traces", "metrics"))
        span = found["traces"][0]
        self.assertNotEqual(first_bytes(span, 1).hex(), trace)
        self.assertFalse(first_bytes(span, 4))
        self.assertFalse(found["logs"])
        self.session("invalid")

    def test_logs_only(self):
        self.start(traces=False)
        request_id = self.session("invalid")
        found = self.collect(("logs", "metrics"))
        self.assertFalse(found["traces"])
        [row] = [r for r in found["logs"] if event_name(r) == "http.request.completed"]
        self.assertEqual(attributes(row, 6)["request.id"], request_id)
        self.assertFalse(first_bytes(row, 9) or first_bytes(row, 10))

    def test_shutdown_drains_pending_batches(self):
        self.start(delay="60000")
        request_id = self.session("invalid")
        self.stop_server()
        self.assertEqual(self.server.returncode, 0)
        found = self.collect(("logs", "traces"))
        self.assertIn(request_id, [attributes(row, 6).get("request.id") for row in found["logs"]])
        self.assertEqual(attributes(found["traces"][0], 9)["request.id"], request_id)

    def test_rejection_event_has_context_without_login_secrets(self):
        self.start()
        challenge = self.login_challenge("admin-code")
        _, binding = self.request("POST", "/api/admin/v1/AuthService/BeginTotpBinding",
                                  {"challenge": challenge})
        secret = binding["data"]["secret"]
        now = time.time()
        valid = {admin_api.totp_code(secret, now + 30 * step) for step in range(-2, 3)}
        wrong = next(f"{n:06d}" for n in range(6) if f"{n:06d}" not in valid)
        response, _ = self.request("POST", "/api/admin/v1/AuthService/VerifyTotp",
                                   {"challenge": challenge, "code": wrong})
        self.assertEqual(response.status, 401)
        found = self.collect(("traces", "logs"), 4)
        rejected = [r for r in found["logs"] if event_name(r) == "totp.rejected"]
        self.assertEqual(len(rejected), 1)
        row = rejected[0]
        request_id = response.getheader("X-Request-Id")
        self.assertEqual(attributes(row, 6)["request.id"], request_id)
        [span] = [s for s in found["traces"] if attributes(s, 9)["request.id"] == request_id]
        self.assertEqual(first_bytes(row, 9), first_bytes(span, 1))
        self.assertEqual(first_bytes(row, 10), first_bytes(span, 2))
        for _, data, _ in self.received.copy():
            self.assertFalse(any(v.encode() in data for v in (challenge, secret, "admin-code")))
        self.assertTrue(set(attributes(row, 6)) <= {
            "request.id", "code.namespace", "code.line.number", "wearbase.rpc", "http.route",
        })
        self.assertTrue(all(wrong not in str(value) for value in attributes(row, 6).values()
                            if value != request_id))

    def test_refuses_missing_credentials_and_inherited_headers(self):
        for signal in ("TRACES", "LOGS"):
            for ambient in (False, True):
                settings = {"WEARBASE_TRACEWAY_" + signal: "true"}
                if ambient:
                    settings["WEARBASE_TRACEWAY_URL"] = "http://127.0.0.1:1"
                    settings["WEARBASE_TRACEWAY_WRITE_TOKEN"] = secrets.token_hex(24)
                    settings[f"OTEL_EXPORTER_OTLP_{signal}_HEADERS"] = "name=secret-sentinel"
                with self.subTest(signal=signal, ambient=ambient), tempfile.TemporaryDirectory() as tmp:
                    result = subprocess.run([BINARY, "serve", "--port", "0"], cwd=tmp, capture_output=True,
                                            env=admin_api.memory_environment(**settings), timeout=5)
                    self.assertNotEqual(result.returncode, 0)
                    output = result.stdout + result.stderr
                    self.assertTrue(b"Traceway" in output)
                    self.assertFalse(b"secret-sentinel" in output)
                    if ambient:
                        self.assertFalse(settings["WEARBASE_TRACEWAY_WRITE_TOKEN"].encode() in output)

    def test_metrics_only_by_default(self):
        self.start(traces=None, logs=None)
        self.session("invalid")
        found = self.collect(("metrics",))
        self.assertFalse(found["traces"] or found["logs"])


if __name__ == "__main__":
    if pg._candidate_binary_problem():
        sys.exit("Set WEARBASE_BINARY to the executable built for this test")
    admin_api.BINARY = BINARY
    if ARG_BINARY:
        sys.argv.pop(1)
    unittest.main(verbosity=2)

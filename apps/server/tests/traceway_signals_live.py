"""Trace and log readback from disposable Traceway. No Agent, cloud or shared database."""

import datetime
import http.client
import json
import secrets
import time
import unittest
from urllib.parse import quote

import admin_api
import pg_concurrency as pg
from traceway_live import disposable_traceway


def read(case, instance, now, method, route, query=None):
    host, port, auth = instance
    conn = http.client.HTTPConnection(host, port, timeout=5)
    try:
        url = f"/api/{route}?projectId={auth['project']['id']}"
        if method == "GET":
            url += "&at=" + quote(now.isoformat())
        conn.request(method, url, json.dumps(query) if query is not None else None,
                     {"Authorization": "Bearer " + auth["token"], "Content-Type": "application/json"})
        result = conn.getresponse()
        raw = result.read()
        case.assertFalse(b"secret-sentinel" in raw)
        if result.status == 404:
            return {}
        case.assertEqual(result.status, 200)
        return json.loads(raw)
    finally:
        conn.close()

class TracewaySignalsLive(admin_api.AdminApiCase):
    def test_readback(self):
        self.assertIsNone(pg._candidate_binary_problem())
        instance = disposable_traceway(self)
        host, port, auth = instance
        self.start_server(WEARBASE_TRACEWAY_URL=f"http://{host}:{port}",
                          WEARBASE_TRACEWAY_WRITE_TOKEN=auth["project"]["token"],
                          WEARBASE_TRACEWAY_TRACES="true", WEARBASE_TRACEWAY_LOGS="true",
                          OTEL_BSP_SCHEDULE_DELAY="200", OTEL_BLRP_SCHEDULE_DELAY="200")
        trace, parent = secrets.token_hex(16), secrets.token_hex(8)
        response, _ = self.request("GET", "/api/admin/v1/session?code=secret-sentinel",
                                   headers={"traceparent": f"00-{trace}-{parent}-01"})
        self.assertEqual(response.status, 401)
        request_id = response.getheader("X-Request-Id")
        self.assertTrue(request_id)

        now = datetime.datetime.now(datetime.timezone.utc)
        query = {"traceId": trace, "fromDate": (now - datetime.timedelta(minutes=5)).isoformat(),
                 "toDate": (now + datetime.timedelta(minutes=5)).isoformat(),
                 "pagination": {"page": 1, "pageSize": 10}}
        for _ in range(6):
            time.sleep(3)
            logs = read(self, instance, now, "POST", "logs", query).get("data") or []
            spans = read(self, instance, now, "GET", "spans/traces/" + trace).get("spans") or []
            access = [r for r in logs if r["traceId"] == trace and r["body"] == "http.request.completed"]
            matching = [s for s in spans if s["traceId"] == trace and s["parentSpanId"] == parent]
            if access and matching:
                self.assertEqual(len(access), 1)
                self.assertEqual(len(matching), 1)
                log, span = access[0], matching[0]
                self.assertEqual(log["spanId"], span["spanId"])
                self.assertTrue(request_id in json.dumps(log["logAttributes"]))
                self.assertEqual(log["serviceName"], span["serviceName"])
                self.assertEqual(span["name"], "AuthService/GetSession")
                self.assertEqual(str(span["httpStatus"]), "401")
                search = query | {"kind": 2, "serviceName": span["serviceName"],
                                  "attributeFilters": [
                                      {"key": "request.id", "value": request_id},
                                      {"key": "wearbase.status_class", "value": "4xx"}]}
                results = read(self, instance, now, "POST", "spans/search", search)
                self.assertEqual([s["spanId"] for s in results["data"]], [span["spanId"]])
                search["attributeFilters"][1]["value"] = "5xx"
                self.assertFalse(read(self, instance, now, "POST", "spans/search", search).get("data"))
                route = f"spans/traces/{trace}/spans/{span['spanId']}/attributes"
                attrs = read(self, instance, now, "GET", route)["attributes"]
                self.assertEqual(attrs["request.id"], request_id)
                self.assertEqual(attrs["wearbase.rpc"], span["name"])
                self.assertEqual(str(attrs["http.response.status_code"]), "401")
                foreign = query | {"attributeFilters": [
                    {"scope": "resource", "key": "deployment.environment.name", "value": "other"}]}
                self.assertFalse(read(self, instance, now, "POST", "logs", foreign).get("data"))
                return
        self.fail("Missing trace or log readback")


if __name__ == "__main__":
    admin_api.BINARY = pg.BINARY
    unittest.main(argv=["traceway_signals_live"], verbosity=2)

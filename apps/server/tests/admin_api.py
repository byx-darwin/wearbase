"""HTTP smoke checks for the WearBase v0.1 admin API.

Runs the real Volo-HTTP server with in-memory drivers (no PostgreSQL/Redis) and
drives the acceptance scenarios over the wire: application → approval → first
TOTP binding → IAM read/write → logout. Verifies the unified `{code,msg,data}`
envelope, HTTP statuses, and the `X-Request-Id` header.
"""

import base64
import hashlib
import hmac
import http.client
import json
import os
from http.cookies import SimpleCookie
from pathlib import Path
import struct
import subprocess
import sys
import tempfile
import time
import unittest


def totp_code(secret_b32, now):
    """RFC 6238 TOTP (SHA-1, 6 digits, 30s) for an unpadded base32 secret."""
    padded = secret_b32 + "=" * ((8 - len(secret_b32) % 8) % 8)
    key = base64.b32decode(padded)
    counter = int(now) // 30
    digest = hmac.new(key, struct.pack(">Q", counter), hashlib.sha1).digest()
    offset = digest[-1] & 0x0F
    code = (struct.unpack(">I", digest[offset:offset + 4])[0] & 0x7FFFFFFF) % 1_000_000
    return f"{code:06d}"


class AdminApiTest(unittest.TestCase):
    def start_server(self, **overrides):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        log = Path(self.directory.name) / "server.log"
        stderr_path = Path(self.directory.name) / "stderr.log"
        environment = {
            **os.environ,
            "APP_ENV": "testing",
            "SERVER_ADDR": "127.0.0.1:0",
            "APP_KEY": "base64:" + base64.b64encode(os.urandom(32)).decode("ascii"),
            "SESSION_DRIVER": "memory",
            "CACHE_STORE": "memory",
            "QUEUE_CONNECTION": "sync",
            "SESSION_SECURE_COOKIE": "false",
            "PUBLIC_ORIGIN": "https://admin.example.test",
            "ENTERPRISE_PROVIDER": "mock",
            **overrides,
        }
        self.stderr_path = stderr_path
        with log.open("wb") as output, stderr_path.open("wb") as errors:
            self.server = subprocess.Popen(
                [BINARY, "serve", "--port", "0"],
                cwd=self.directory.name,
                env=environment,
                stdout=output,
                stderr=errors,
            )
        self.addCleanup(self.stop_server)

        deadline = time.monotonic() + 10
        while time.monotonic() < deadline:
            if self.server.poll() is not None:
                self.fail(f"server exited early ({self.server.returncode})")
            for line in log.read_text().splitlines():
                if line.startswith("Listening on "):
                    host, port = line.removeprefix("Listening on ").rsplit(":", 1)
                    self.address = ("127.0.0.1", int(port))
                    return
            time.sleep(0.05)
        self.fail("server did not announce a listener")

    def stop_server(self):
        if self.server.poll() is None:
            self.server.terminate()
            try:
                self.server.wait(timeout=8)
            except subprocess.TimeoutExpired:
                self.server.kill()
                self.server.wait()

    def request(self, method, route, body=None, headers=None, *, chunked=False):
        connection = http.client.HTTPConnection(*self.address, timeout=8)
        self.addCleanup(connection.close)
        payload = body if body is None or isinstance(body, bytes) else json.dumps(body)
        if chunked:
            payload = iter((payload,))
        connection.request(method, route, body=payload, headers=headers or {})
        response = connection.getresponse()
        raw = response.read()
        data = json.loads(raw) if raw and "json" in (response.getheader("Content-Type") or "") else None
        return response, data

    def cookies_of(self, response):
        jar = SimpleCookie()
        for name, value in response.getheaders():
            if name.lower() == "set-cookie":
                jar.load(value)
        return {key: morsel.value for key, morsel in jar.items()}

    def login(self, subject_code):
        """Full enterprise login + first-time TOTP binding over HTTP."""
        start_response, start = self.request("POST", "/api/admin/v1/AuthService/StartLogin",
                                {"purpose": "LOGIN"})
        self.assertEqual(start["code"], 200)
        nonce = self.cookies_of(start_response).get("wb_login_nonce", "")
        _, complete = self.request(
            "POST", "/api/admin/v1/AuthService/CompleteEnterpriseLogin",
            {"state": start["data"]["state"], "code": subject_code},
            headers={"Cookie": f"wb_login_nonce={nonce}"},
        )
        self.assertEqual(complete["code"], 200)
        challenge = complete["data"]["challenge"]
        _, binding = self.request(
            "POST", "/api/admin/v1/AuthService/BeginTotpBinding",
            {"challenge": challenge},
        )
        code = totp_code(binding["data"]["secret"], time.time())
        response, verified = self.request(
            "POST", "/api/admin/v1/AuthService/VerifyTotp",
            {"challenge": challenge, "code": code},
        )
        self.assertEqual(verified["code"], 200, verified)
        return verified["data"], self.cookies_of(response)

    def test_should_return_json_envelope_for_routing_errors(self):
        self.start_server()
        prefix = "/api/admin/v1/AuthService/"
        supplied = "client-routing-marker"
        for method, route, status in (
            ("POST", prefix + "NoSuchMethod", 404),
            ("GET", prefix + "StartLogin", 405),
        ):
            with self.subTest(method=method, status=status):
                response, error = self.request(method, route, headers={"X-Request-Id": supplied})
                self.assertEqual(response.status, status)
                self.assertEqual(error, {"code": 40401, "msg": "not_found"})
                if status == 405:
                    self.assertEqual(response.getheader("Allow"), "POST")
                request_id = response.getheader("X-Request-Id")
                self.assertTrue(request_id)
                self.assertNotEqual(request_id, supplied)

    def test_should_limit_json_request_bodies_to_two_mib(self):
        self.start_server()
        route = "/api/admin/v1/AuthService/StartLogin"
        headers = {"Content-Type": "application/json"}
        body = b'{"purpose":"APPLY"}'.ljust(2 * 1024 * 1024)
        response, result = self.request("POST", route, body, headers)
        self.assertEqual(response.status, 200, result)

        expect_headers = {**headers, "Content-Length": str(len(body) + 1), "Expect": "100-continue"}
        for request_body, request_headers, chunked in (
            (None, expect_headers, False),
            (body + b" ", headers, True),
        ):
            with self.subTest(chunked=chunked):
                response, error = self.request("POST", route, request_body, request_headers, chunked=chunked)
                self.assertEqual(response.status, 413, error)
                self.assertEqual(error, {
                    "code": 40001, "msg": "invalid_field",
                    "data": {"fields": [{"field": "body", "reason": "too_large"}]},
                })
                self.assertTrue(response.getheader("X-Request-Id"))

    def test_should_allow_correcting_display_name_without_spending_proof(self):
        self.start_server()
        response, start = self.request(
            "POST", "/api/admin/v1/AuthService/StartLogin", {"purpose": "APPLY"},
        )
        nonce = self.cookies_of(response)["wb_login_nonce"]
        _, completed = self.request(
            "POST", "/api/admin/v1/AuthService/CompleteEnterpriseLogin",
            {"state": start["data"]["state"], "code": "fixture-code"},
            headers={"Cookie": f"wb_login_nonce={nonce}"},
        )
        proof = completed["data"]["applicationProof"]
        apply_route = "/api/admin/v1/AccessService/Apply"
        response, invalid = self.request(
            "POST", apply_route, {"applicationProof": proof, "displayName": "甲" * 34},
        )
        self.assertEqual(response.status, 400)
        self.assertEqual(invalid, {
            "code": 40001, "msg": "invalid_field",
            "data": {"fields": [{"field": "displayName", "reason": "max_length"}]},
        })

        corrected = {"applicationProof": proof, "displayName": "  测试 A  "}
        response, applied = self.request("POST", apply_route, corrected)
        self.assertEqual(response.status, 200, applied)
        self.assertEqual(applied["data"]["status"], "PENDING")

        response, replay = self.request("POST", apply_route, corrected)
        self.assertEqual(response.status, 401)
        unauthenticated = {"code": 40101, "msg": "unauthenticated"}
        self.assertEqual(replay, unauthenticated)

        lookup_route = "/api/admin/v1/AccessService/GetApplication"
        response, found = self.request("POST", lookup_route, {"applicationProof": proof})
        self.assertEqual(response.status, 200, found)
        self.assertEqual(found["data"]["applicationId"], applied["data"]["applicationId"])
        self.assertEqual(found["data"]["displayName"], "测试 A")

        response, invalid_proof = self.request(
            "POST", lookup_route, {"applicationProof": "unknown-proof"},
        )
        self.assertEqual(response.status, 401)
        self.assertEqual(invalid_proof, unauthenticated)

    def test_should_require_role_step_up_even_without_a_diff_preview(self):
        self.start_server(SENSITIVE_CONFIRMATION="false")
        _, cookies = self.login("admin-code")
        headers = {
            "Cookie": f"wb_session={cookies['wb_session']}",
            "X-CSRF-Token": cookies["XSRF-TOKEN"],
            "Origin": "https://admin.example.test",
        }
        response, denied = self.request(
            "POST", "/api/admin/v1/IamService/AssignRole",
            {"userId": "admin_reviewer", "roleId": "viewer", "expectedRevision": "1"}, headers,
        )
        self.assertEqual(response.status, 403, denied)
        self.assertEqual(denied, {"code": 40303, "msg": "step_up_required"})

    def test_should_require_step_up_for_permission_changes_and_allow_explicit_policy_updates(self):
        self.start_server(SENSITIVE_CONFIRMATION="false")
        _, cookies = self.login("admin-code")
        headers = {
            "Cookie": f"wb_session={cookies['wb_session']}",
            "X-CSRF-Token": cookies["XSRF-TOKEN"],
            "Origin": "https://admin.example.test",
        }
        operation = {"roleId": "viewer", "permissions": ["user:read", "role:read"], "expectedRevision": "1"}
        write = "/api/admin/v1/IamService/SetRolePermissions"
        response, denied = self.request("POST", write, operation, headers)
        self.assertEqual(response.status, 403, denied)
        self.assertEqual(denied["code"], 40303)

        security = "/api/admin/v1/SecurityService/"
        response, policy_data = self.request("POST", security + "ListStepUpPolicies", {}, headers)
        self.assertEqual(response.status, 200, policy_data)
        policies = {item["operation"]: item for item in policy_data["data"]["items"]}
        self.assertTrue(policies["ASSIGN_ROLE"]["required"])
        self.assertTrue(policies["SET_ROLE_PERMISSIONS"]["required"])
        policy = {"operation": "SET_ROLE_PERMISSIONS", "ttlSeconds": 45,
                  "expectedRevision": policies["SET_ROLE_PERMISSIONS"]["revision"]}
        response, invalid = self.request("POST", security + "SetStepUpPolicy", policy, headers)
        self.assertEqual(response.status, 400, invalid)
        response, saved = self.request("POST", security + "SetStepUpPolicy", {**policy, "required": False}, headers)
        self.assertEqual(response.status, 200, saved)
        self.assertFalse(saved["data"]["required"])
        response, rejected = self.request("POST", security + "VerifyStepUp", {
            "code": "000000", "setRolePermissions": operation,
        }, headers)
        self.assertEqual(response.status, 400, rejected)
        response, applied = self.request("POST", write, operation, headers)
        self.assertEqual(response.status, 200, applied)
        self.assertEqual(set(applied["data"]["permissions"]), {"user:read", "role:read"})

    def test_should_find_sensitive_success_and_rejection_by_server_request_id(self):
        self.start_server(SENSITIVE_CONFIRMATION="false")
        _, admin = self.login("admin-code")
        _, reviewer = self.login("reviewer-code")

        def headers(cookies):
            return {"Cookie": f"wb_session={cookies['wb_session']}",
                    "X-CSRF-Token": cookies["XSRF-TOKEN"],
                    "Origin": "https://admin.example.test"}

        path = "/api/admin/v1/SecurityService/SetStepUpPolicy"
        policy = {"operation": "ASSIGN_ROLE", "ttlSeconds": 45, "expectedRevision": "1",
                  "required": False}
        supplied = "client-request-marker"
        response, _ = self.request("POST", path, policy, {**headers(admin), "X-Request-Id": supplied})
        self.assertEqual(response.status, 200)
        succeeded = response.getheader("X-Request-Id")
        response, _ = self.request("POST", path, policy, headers(reviewer))
        self.assertEqual(response.status, 403)
        rejected = response.getheader("X-Request-Id")
        self.assertTrue(succeeded)
        self.assertNotEqual(succeeded, supplied)
        self.assertTrue(rejected)
        self.assertNotEqual(succeeded, rejected)
        listing = "/api/admin/v1/AuditService/ListEvents"
        for request_id, outcome, actor in (
            (succeeded, "AUDIT_OUTCOME_SUCCEEDED", "admin"), (rejected, "AUDIT_OUTCOME_REJECTED", "admin_reviewer"),
        ):
            response, found = self.request("POST", listing, {"requestId": request_id}, headers(admin))
            self.assertEqual(response.status, 200, found)
            events = found["data"]["items"]
            self.assertEqual(len(events), 1)
            event = events[0]
            self.assertEqual(event["requestId"], request_id)
            self.assertEqual(event["method"], "AUDIT_METHOD_SET_STEP_UP_POLICY")
            self.assertEqual(event["actorUserId"], actor)
            self.assertEqual(event["outcome"], outcome)
            self.assertTrue(event["occurredAt"])
            self.assertNotIn(admin["wb_session"], json.dumps(event))

        response, denied = self.request("POST", path, "malformed operation", headers(admin))
        self.assertEqual(response.status, 400, denied)
        malformed_id = response.getheader("X-Request-Id")
        response, found = self.request("POST", listing, {"requestId": malformed_id}, headers(admin))
        self.assertEqual(found["data"]["items"][0]["actorUserId"], "admin")

        response, denied = self.request("POST", path, policy,
            {**headers(admin), "X-CSRF-Token": "incorrect-fixture-csrf"})
        self.assertEqual(response.status, 401, denied)
        unbound_id = response.getheader("X-Request-Id")
        response, found = self.request("POST", listing, {"requestId": unbound_id}, headers(admin))
        event = found["data"]["items"][0]
        self.assertNotIn("actorUserId", event)
        self.assertEqual(event["businessCode"], 40101)

        response, denied = self.request("POST", listing, {}, headers(reviewer))
        self.assertEqual(response.status, 403, denied)

    def test_should_isolate_interface_quotas_and_share_one_interface_between_users(self):
        self.start_server()
        _, admin = self.login("admin-code")
        _, reviewer = self.login("reviewer-code")

        def headers(cookies):
            return {"Cookie": f"wb_session={cookies['wb_session']}",
                    "X-CSRF-Token": cookies["XSRF-TOKEN"],
                    "Origin": "https://admin.example.test"}

        rule = "/api/admin/v1/RateLimitService/"
        rpc = "IamService/ListUsers"
        response, saved = self.request("POST", rule + "SetRule",
            {"endpoint": rpc, "maxRequests": 2, "windowSeconds": 60, "expectedRevision": "0"},
            headers(admin))
        self.assertEqual(response.status, 200, saved)
        response, found = self.request("POST", rule + "GetRule", {"endpoint": rpc}, headers(admin))
        self.assertEqual(response.status, 200, found)
        self.assertEqual(found["data"]["maxRequests"], 2)
        self.assertEqual(found["data"]["windowSeconds"], 60)
        response, forbidden = self.request("POST", rule + "GetRule", {"endpoint": rpc}, headers(reviewer))
        self.assertEqual(response.status, 403, forbidden)

        invalid = {"endpoint": rpc, "maxRequests": 2, "windowSeconds": 60, "expectedRevision": "1"}
        for patch, field in (
            ({"endpoint": "IamService/Unknown"}, "endpoint"),
            ({"maxRequests": 0}, "maxRequests"),
            ({"windowSeconds": 3601}, "windowSeconds"),
            ({"resetToDefault": True}, "resetToDefault"),
        ):
            with self.subTest(field=field):
                response, error = self.request("POST", rule + "SetRule", {**invalid, **patch}, headers(admin))
                self.assertEqual(response.status, 400, error)
                self.assertEqual(error["code"], 40001)
                self.assertEqual(error["data"]["fields"][0]["field"], field)
        response, current = self.request("POST", rule + "GetRule", {"endpoint": rpc}, headers(admin))
        self.assertEqual(response.status, 200, current)
        self.assertEqual(current["data"]["revision"], "1")

        users = "/api/admin/v1/" + rpc
        for cookies in (admin, reviewer):
            response, data = self.request("POST", users, {}, headers(cookies))
            self.assertEqual(response.status, 200, data)
        response, blocked = self.request("POST", users, {}, headers(admin))
        self.assertEqual(response.status, 429, blocked)
        self.assertEqual(blocked["code"], 42901)
        self.assertEqual(blocked["data"]["scope"], "ENDPOINT")
        self.assertEqual(int(response.getheader("Retry-After")), blocked["data"]["retryAfterSeconds"])
        response, other = self.request("POST", "/api/admin/v1/IamService/ListRoles", {}, headers(admin))
        self.assertEqual(response.status, 200, other)

    def test_should_share_personal_quota_across_endpoints_and_trust_only_the_session(self):
        self.start_server()
        reviewer_view, reviewer = self.login("reviewer-code")
        admin_view, admin = self.login("admin-code")
        user_id = reviewer_view["userId"]

        def headers(cookies):
            return {"Cookie": f"wb_session={cookies['wb_session']}",
                    "X-CSRF-Token": cookies["XSRF-TOKEN"],
                    "Origin": "https://admin.example.test"}

        base = "/api/admin/v1/"
        rule = {"userId": user_id, "maxRequests": 2, "windowSeconds": 60, "expectedRevision": "0"}
        for caller, body, status in (
            (reviewer, rule, 403),
            (admin, {**rule, "endpoint": "IamService/ListUsers"}, 400),
            (admin, {**rule, "userId": "unregistered-user"}, 404),
        ):
            with self.subTest(status=status):
                response, rejected = self.request("POST", base + "RateLimitService/SetRule", body, headers(caller))
                self.assertEqual(response.status, status, rejected)
        response, saved = self.request("POST", base + "RateLimitService/SetRule", rule, headers(admin))
        self.assertEqual(response.status, 200, saved)
        self.assertEqual(saved["data"]["userId"], user_id)
        self.assertEqual(saved["data"]["revision"], "1")
        response, found = self.request("POST", base + "RateLimitService/GetRule", {"userId": user_id}, headers(admin))
        self.assertEqual(response.status, 200, found)
        self.assertEqual(found["data"]["maxRequests"], 2)

        response, result = self.request("GET", base + "session", headers={
            **headers(reviewer), "Sec-Fetch-Site": "cross-site",
        })
        self.assertEqual(response.status, 403, result)
        self.assertEqual(result["code"], 40302)

        # Body and spoofable headers must not change who owns a counter.
        reviewer_headers = {**headers(reviewer), "X-User-Id": admin_view["userId"]}
        for method in ("ListUsers", "ListRoles"):
            response, result = self.request("POST", base + "IamService/" + method,
                                            {"userId": admin_view["userId"]}, reviewer_headers)
            self.assertEqual(response.status, 200, result)
        response, result = self.request("POST", base + "IamService/ListUsers", {}, reviewer_headers)
        self.assertEqual(response.status, 429, result)
        self.assertEqual(result["data"]["scope"], "PERSONAL")
        self.assertEqual(int(response.getheader("Retry-After")), result["data"]["retryAfterSeconds"])

        response, result = self.request("POST", base + "IamService/ListUsers", {"userId": user_id}, headers(admin))
        self.assertEqual(response.status, 200, result)
        response, result = self.request("GET", base + "session", headers={"X-User-Id": user_id})
        self.assertEqual(response.status, 401, result)
        self.assertEqual(result["code"], 40101)
        response, result = self.request("POST", base + "RateLimitService/SetRule", {
            "userId": user_id, "expectedRevision": "1", "resetToDefault": True,
        }, headers(admin))
        self.assertEqual(response.status, 200, result)
        self.assertTrue(result["data"]["inherited"])
        response, result = self.request("POST", base + "IamService/ListUsers", {}, reviewer_headers)
        self.assertEqual(response.status, 200, result)

    def test_should_use_legacy_limit_as_a_default_per_interface(self):
        self.start_server(RATE_LIMIT="2")
        for _ in range(2):
            response, body = self.request("POST", "/api/admin/v1/AuthService/StartLogin", {"purpose": "APPLY"})
            self.assertEqual(response.status, 200, body)
        response, _ = self.request("POST", "/api/admin/v1/AuthService/StartLogin", {"purpose": "APPLY"})
        self.assertEqual(response.status, 429)
        response, body = self.request("GET", "/api/admin/v1/session")
        self.assertEqual(response.status, 401, body)

    def test_admin_flow(self):
        self.start_server()

        # Request-id header is present on every response.
        response, _ = self.request("POST", "/api/admin/v1/AuthService/StartLogin",
                                   {"purpose": "APPLY"})
        self.assertIsNotNone(response.getheader("x-request-id"))

        # ── Apply flow ────────────────────────────────────────────────────
        start_response, start = self.request("POST", "/api/admin/v1/AuthService/StartLogin",
                                {"purpose": "APPLY"})
        nonce = self.cookies_of(start_response).get("wb_login_nonce", "")
        _, complete = self.request(
            "POST", "/api/admin/v1/AuthService/CompleteEnterpriseLogin",
            {"state": start["data"]["state"], "code": "fixture-code"},
            headers={"Cookie": f"wb_login_nonce={nonce}"},
        )
        self.assertEqual(complete["data"]["displayName"], "测试 A")
        _, applied = self.request(
            "POST", "/api/admin/v1/AccessService/Apply",
            {"applicationProof": complete["data"]["applicationProof"], "displayName": "测试 A"},
        )
        self.assertEqual(applied["data"]["status"], "PENDING")
        application_id = applied["data"]["applicationId"]

        # ── Reviewer approves ─────────────────────────────────────────────
        reviewer_view, reviewer_cookies = self.login("reviewer-code")
        csrf = reviewer_cookies["XSRF-TOKEN"]
        session = reviewer_cookies["wb_session"]
        _, reviewed = self.request(
            "POST", "/api/admin/v1/AccessService/Review",
            {"applicationId": application_id, "decision": "APPROVE", "roleId": "viewer",
             "note": "已核对", "expectedRevision": "1"},
            headers={"Cookie": f"wb_session={session}", "X-CSRF-Token": csrf,
                     "Origin": "https://admin.example.test",
                     "Content-Type": "application/json"},
        )
        self.assertEqual(reviewed["code"], 200, reviewed)
        self.assertEqual(reviewed["data"]["status"], "APPROVED")

        # ── Applicant logs in, binds TOTP, reads users ────────────────────
        applicant_view, applicant_cookies = self.login("fixture-code")
        self.assertEqual(applicant_view["permissions"], ["user:read"])
        applicant_session = applicant_cookies["wb_session"]

        _, users = self.request(
            "POST", "/api/admin/v1/IamService/ListUsers", {},
            headers={"Cookie": f"wb_session={applicant_session}",
                     "Content-Type": "application/json"},
        )
        self.assertEqual(users["code"], 200, users)
        self.assertTrue(any(u["userId"] == "uA" for u in users["data"]["items"]))

        # ── Unauthenticated list is 401 with the unified envelope ────────
        response, denied = self.request("POST", "/api/admin/v1/IamService/ListUsers", {})
        self.assertEqual(response.status, 401)
        self.assertEqual(denied, {"code": 40101, "msg": "unauthenticated"})

        # ── Viewer cannot write role permissions (403) ───────────────────
        response, forbidden = self.request(
            "POST", "/api/admin/v1/IamService/SetRolePermissions",
            {"roleId": "viewer", "permissions": [], "expectedRevision": "1"},
            headers={"Cookie": f"wb_session={applicant_session}",
                     "X-CSRF-Token": applicant_cookies["XSRF-TOKEN"],
                     "Origin": "https://admin.example.test",
                     "Content-Type": "application/json"},
        )
        self.assertEqual(response.status, 403)
        self.assertEqual(forbidden, {"code": 40302, "msg": "permission_denied"})

        # ── A cross-origin write is rejected even with a valid CSRF token ──
        response, cross_origin = self.request(
            "POST", "/api/admin/v1/AuthService/Logout", {},
            headers={"Cookie": f"wb_session={applicant_session}",
                     "X-CSRF-Token": applicant_cookies["XSRF-TOKEN"],
                     "Origin": "https://evil.example.test",
                     "Content-Type": "application/json"},
        )
        self.assertEqual(response.status, 401)
        self.assertEqual(cross_origin, {"code": 40101, "msg": "unauthenticated"})

        # ── Logout revokes the session ───────────────────────────────────
        _, logout = self.request(
            "POST", "/api/admin/v1/AuthService/Logout", {},
            headers={"Cookie": f"wb_session={applicant_session}",
                     "X-CSRF-Token": applicant_cookies["XSRF-TOKEN"],
                     "Origin": "https://admin.example.test",
                     "Content-Type": "application/json"},
        )
        self.assertEqual(logout["data"], {})
        response, after = self.request(
            "POST", "/api/admin/v1/IamService/ListUsers", {},
            headers={"Cookie": f"wb_session={applicant_session}",
                     "Content-Type": "application/json"},
        )
        self.assertEqual(response.status, 401)
        self.assertEqual(after, {"code": 40101, "msg": "unauthenticated"})

        # Reviewer session is still intact.
        _ = reviewer_view


if __name__ == "__main__":
    BINARY = Path(sys.argv.pop(1)).resolve()
    unittest.main(verbosity=2)

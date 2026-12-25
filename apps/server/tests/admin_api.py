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
from http.cookies import SimpleCookie
from pathlib import Path
import struct
import subprocess
import sys
import tempfile
import time
import unittest

from replay_env import memory_environment


def totp_code(secret_b32, now):
    """RFC 6238 TOTP (SHA-1, 6 digits, 30s) for an unpadded base32 secret."""
    padded = secret_b32 + "=" * ((8 - len(secret_b32) % 8) % 8)
    key = base64.b32decode(padded)
    counter = int(now) // 30
    digest = hmac.new(key, struct.pack(">Q", counter), hashlib.sha1).digest()
    offset = digest[-1] & 0x0F
    code = (struct.unpack(">I", digest[offset:offset + 4])[0] & 0x7FFFFFFF) % 1_000_000
    return f"{code:06d}"


class AdminApiCase(unittest.TestCase):
    """Isolated server, request and login helpers shared by the JSON suites."""

    def start_server(self, **overrides):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        log = Path(self.directory.name) / "server.log"
        stderr_path = Path(self.directory.name) / "stderr.log"
        environment = memory_environment(**overrides)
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

    def login_challenge(self, subject_code):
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
        return complete["data"]["challenge"]

    def login(self, subject_code):
        """Full enterprise login + first-time TOTP binding over HTTP."""
        challenge = self.login_challenge(subject_code)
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


class AdminApiTest(AdminApiCase):
    def test_should_keep_redacted_login_diagnostics_after_module_moves(self):
        self.start_server(LOG_FORMAT="json", LOG_CHANNEL="stderr", RUST_LOG="warn",
                          APP_LOG_BOUNDED_FILE="true")
        self.login("admin-code")
        challenge = self.login_challenge("admin-code")
        response, body = self.request("POST", "/api/admin/v1/AuthService/VerifyTotp",
                                      {"challenge": challenge, "code": "invalid-canary"})
        self.assertEqual((response.status, body["code"]), (401, 40104))
        self.stop_server()
        rows = [json.loads(line) for path in Path(self.directory.name).rglob("events-*.jsonl")
                for line in path.read_text().splitlines()]
        rejected = [row for row in rows if row.get("target") == "wearbase::totp"]
        self.assertEqual(len(rejected), 1)
        self.assertEqual(rejected[0]["request_id"], response.getheader("X-Request-Id"))
        self.assertEqual(rejected[0]["reason"], "malformed")
        self.assertEqual(rejected[0]["operation"], "login")
        self.assertFalse(any(value in json.dumps(rows) for value in (challenge, "invalid-canary")))

    def test_should_persist_registered_menu_preferences_and_audit_the_write(self):
        self.start_server()
        _, admin = self.login("admin-code")
        _, reviewer = self.login("reviewer-code")
        list_route = "/api/admin/v1/IamService/ListMenuRules"
        save_route = "/api/admin/v1/IamService/SaveMenuRule"
        def headers(cookies):
            return {"Cookie": f"wb_session={cookies['wb_session']}", "X-CSRF-Token": cookies["XSRF-TOKEN"],
                    "Origin": "https://admin.example.test"}

        self.assertEqual(self.request("POST", list_route, {})[0].status, 401)
        response, initial = self.request("POST", list_route, {}, headers(reviewer))
        self.assertEqual((response.status, initial["data"]["items"]), (200, []))
        draft = {"path": "/admin/users", "title": "成员账号", "sortOrder": 50, "hidden": True, "expectedRevision": "0"}
        self.assertEqual(self.request("POST", save_route, draft, headers(reviewer))[0].status, 403)
        for path in ("https://example.test/", "/admin/unknown", "/admin/rules"):
            self.assertEqual(self.request("POST", save_route, {**draft, "path": path}, headers(admin))[0].status, 400)
        response, saved = self.request("POST", save_route, draft, headers(admin))
        self.assertEqual(response.status, 200, saved)
        request_id = response.getheader("X-Request-Id")
        self.assertEqual(saved["data"], {"path": "/admin/users", "title": "成员账号",
                         "sortOrder": 50, "hidden": True, "revision": "1"})
        self.assertEqual(self.request("POST", save_route, draft, headers(admin))[0].status, 409)
        _, listing = self.request("POST", list_route, {}, headers(reviewer))
        self.assertEqual(listing["data"]["items"], [saved["data"]])
        self.assertEqual(self.request("POST", "/api/admin/v1/IamService/ListUsers", {}, headers(reviewer))[0].status, 200)

        _, events = self.request("POST", "/api/admin/v1/AuditService/ListEvents",
            {"requestId": request_id}, headers(admin))
        self.assertEqual(events["data"]["items"][0]["method"], "AUDIT_METHOD_SAVE_MENU_RULE")
        _, reset = self.request("POST", save_route, {"path": "/admin/users", "expectedRevision": "1"}, headers(admin))
        self.assertEqual(reset["data"], {"path": "/admin/users", "revision": "2"})

    def test_should_list_routed_api_resources_only_with_dictionary_permission(self):
        self.start_server()
        route = "/api/admin/v1/IamService/ListApiResources"
        response, _ = self.request("POST", route, {})
        self.assertEqual(response.status, 401)

        _, reviewer = self.login("reviewer-code")
        _, admin = self.login("admin-code")
        def headers(cookies):
            return {"Cookie": f"wb_session={cookies['wb_session']}"}

        response, body = self.request("POST", route, {}, headers(reviewer))
        self.assertEqual(response.status, 403)
        self.assertEqual(body["code"], 40302)
        response, body = self.request("POST", route, {}, headers(admin))
        self.assertEqual(response.status, 200)
        items = {item["rpc"]: item for item in body["data"]["items"]}
        self.assertEqual(len(items), len(body["data"]["items"]))
        session = {key: value for key, value in items["AuthService/GetSession"].items() if key != "roleScoped"}
        self.assertEqual(session, {
            "rpc": "AuthService/GetSession", "jsonMethod": "GET",
            "jsonPath": "/api/admin/v1/session",
            "protobufPath": "/pb/admin/v1/AuthService/GetSession",
        })
        self.assertEqual(items["IamService/ListApiResources"]["jsonMethod"], "POST")
        self.assertGreater(len(items), 20)

    def test_should_edit_user_and_revoke_sessions_when_disabled(self):
        self.start_server()
        base = "/api/admin/v1/"

        def headers(cookies):
            return {"Cookie": f"wb_session={cookies['wb_session']}",
                    "X-CSRF-Token": cookies["XSRF-TOKEN"],
                    "Origin": "https://admin.example.test"}

        admin, admin_cookie = self.login("admin-code")
        reviewer, reviewer_cookie = self.login("reviewer-code")
        body = {"userId": reviewer["userId"], "displayName": "Updated Reviewer",
                "status": "DISABLED", "expectedRevision": "1"}
        route = base + "IamService/UpdateUser"
        response, result = self.request("POST", route, body, headers(reviewer_cookie))
        self.assertEqual(response.status, 403, result)
        response, result = self.request("POST", route, {**body, "userId": admin["userId"]}, headers(admin_cookie))
        self.assertEqual(response.status, 403, result)
        response, result = self.request("POST", route, body, headers(admin_cookie))
        self.assertEqual(response.status, 200, result)
        record = result["data"]
        self.assertEqual(record["displayName"], "Updated Reviewer")
        self.assertEqual(record["status"], "DISABLED")
        self.assertEqual(record["revision"], "2")
        self.assertTrue(record["lastLoginAt"])
        response, result = self.request("GET", base + "session", headers=headers(reviewer_cookie))
        self.assertEqual(response.status, 401, result)
        response, start = self.request("POST", base + "AuthService/StartLogin", {"purpose": "LOGIN"})
        nonce = self.cookies_of(response)["wb_login_nonce"]
        response, result = self.request("POST", base + "AuthService/CompleteEnterpriseLogin",
            {"state": start["data"]["state"], "code": "reviewer-code"},
            {"Cookie": f"wb_login_nonce={nonce}"})
        self.assertEqual(response.status, 403, result)
        response, result = self.request("POST", route, body, headers(admin_cookie))
        self.assertEqual(response.status, 409, result)

    def test_should_provision_selected_department_and_protect_directory_changes(self):
        self.start_server()
        base = "/api/admin/v1/"
        request = lambda route, body=None, headers=None: self.request("POST", base + route, body or {}, headers)

        def headers(cookies):
            return {"Cookie": f"wb_session={cookies['wb_session']}",
                    "X-CSRF-Token": cookies["XSRF-TOKEN"],
                    "Origin": "https://admin.example.test"}

        _, admin = self.login("admin-code")
        _, reviewer = self.login("reviewer-code")
        save = "AccessService/SaveDepartment"
        list_route = "AccessService/ListDepartments"
        response, body = request(list_route)
        self.assertEqual(response.status, 401, body)
        response, body = request(save, {"name": "Operations"}, headers(reviewer))
        self.assertEqual(response.status, 403, body)
        response, body = request(save, {"name": "Operations"}, headers(admin))
        self.assertEqual(response.status, 200, body)
        parent = body["data"]["id"]
        response, body = request(save, {"name": "QA", "parentId": parent}, headers(admin))
        self.assertEqual(response.status, 200, body)
        child = body["data"]["id"]
        response, body = request(save, {"id": parent, "name": "Operations", "parentId": child,
                                       "expectedRevision": "1"}, headers(admin))
        self.assertEqual(response.status, 400, body)

        response, start = request("AuthService/StartLogin", {"purpose": "APPLY"})
        nonce = self.cookies_of(response)["wb_login_nonce"]
        _, completed = request("AuthService/CompleteEnterpriseLogin",
                               {"state": start["data"]["state"], "code": "fixture-code"},
                               {"Cookie": f"wb_login_nonce={nonce}"})
        proof = completed["data"]["applicationProof"]
        response, body = request(list_route, {"applicationProof": proof})
        self.assertEqual(response.status, 200, body)
        self.assertEqual([row["id"] for row in body["data"]["items"]], [parent, child])
        self.assertFalse(any("memberCount" in row for row in body["data"]["items"]))
        application = {"applicationProof": proof, "displayName": "Department Fixture"}
        response, body = request("AccessService/Apply", {**application, "departmentId": "0" * 32})
        self.assertEqual(response.status, 400, body)
        response, body = request("AccessService/Apply", {**application, "departmentId": child})
        self.assertEqual(response.status, 200, body)
        application_id = body["data"]["applicationId"]
        response, body = request("AccessService/GetApplication", {"applicationId": application_id}, headers(reviewer))
        self.assertEqual(response.status, 200, body)
        self.assertEqual(body["data"]["departmentId"], child)
        response, body = request("AccessService/Review", {"applicationId": application_id,
                                 "decision": "APPROVE", "expectedRevision": "1"}, headers(reviewer))
        self.assertEqual(response.status, 200, body)
        approved_id = response.getheader("X-Request-Id")
        response, _ = request("AccessService/Review", "bad input", headers(reviewer))
        self.assertEqual(response.status, 400)
        for request_id, code in [(approved_id, 200), (response.getheader("X-Request-Id"), 40001)]:
            self.assertTrue(request_id)
            _, result = request("AuditService/ListEvents", {"requestId": request_id}, headers(admin))
            self.assertEqual([(row["method"], row["actorUserId"], row["businessCode"])
                              for row in result["data"]["items"]],
                             [("AUDIT_METHOD_REVIEW_APPLICATION", "admin_reviewer", code)])
        response, body = request("IamService/ListUsers", {}, headers(admin))
        self.assertEqual(response.status, 200, body)
        fixture = next(row for row in body["data"]["items"] if row["displayName"] == "Department Fixture")
        self.assertEqual(fixture["departmentId"], child)
        self.assertEqual(fixture["roleIds"], [])
        response, body = request(save, {"id": child, "delete": True, "expectedRevision": "1"}, headers(admin))
        self.assertEqual(response.status, 409, body)

    def test_should_list_access_applications_only_for_reviewers(self):
        self.start_server()
        route = "/api/admin/v1/AccessService/ListApplications"
        response, denied = self.request("POST", route, {})
        self.assertEqual(response.status, 401, denied)
        response, start = self.request("POST", "/api/admin/v1/AuthService/StartLogin", {"purpose": "APPLY"})
        nonce = self.cookies_of(response)["wb_login_nonce"]
        _, completed = self.request(
            "POST", "/api/admin/v1/AuthService/CompleteEnterpriseLogin",
            {"state": start["data"]["state"], "code": "fixture-code"},
            {"Cookie": f"wb_login_nonce={nonce}"},
        )
        proof = completed["data"]["applicationProof"]
        _, applied = self.request("POST", "/api/admin/v1/AccessService/Apply", {
            "applicationProof": proof, "displayName": "Directory Fixture",
        })
        _, cookies = self.login("reviewer-code")
        headers = {"Cookie": f"wb_session={cookies['wb_session']}"}
        response, listing = self.request("POST", route, {"search": "directory", "status": "PENDING"}, headers)
        self.assertEqual(response.status, 200, listing)
        items = listing["data"].get("items", [])
        self.assertEqual([item["applicationId"] for item in items], [applied["data"]["applicationId"]])
        self.assertEqual(items[0]["displayName"], "Directory Fixture")
        self.assertTrue(items[0].get("submittedAt"))
        self.assertNotIn("subject", items[0])
        self.assertNotIn("note", items[0])
        _, filtered = self.request("POST", route, {"search": "directory", "status": "REJECTED"}, headers)
        self.assertEqual(filtered["data"].get("items", []), [])

    def test_should_rotate_authenticator_after_enterprise_reauthentication_without_extra_codes(self):
        self.start_server()
        prefix = "/api/admin/v1/AuthService/"
        origin = "https://admin.example.test"

        def call(rpc, body, headers=None, status=200):
            response, result = self.request("POST", prefix + rpc, body, headers)
            self.assertEqual(response.status, status, (result or {}).get("msg"))
            return response, result.get("data")

        def login_challenge():
            nonce_response, start = call("StartLogin", {"purpose": "LOGIN"})
            nonce = self.cookies_of(nonce_response)["wb_login_nonce"]
            _, login = call("CompleteEnterpriseLogin", {"state": start["state"], "code": "admin-code"},
                            {"Cookie": f"wb_login_nonce={nonce}"})
            return login["challenge"]

        initial = login_challenge()
        _, binding = call("BeginTotpBinding", {"challenge": initial})
        now = time.time()
        old_secret = binding["secret"]
        signed_in, _ = call("VerifyTotp", {"challenge": initial, "code": totp_code(old_secret, now - 30)})
        cookies = self.cookies_of(signed_in)
        browser = {"Cookie": f"wb_session={cookies['wb_session']}",
                   "X-CSRF-Token": cookies["XSRF-TOKEN"], "Origin": origin}
        call("StartTotpReplacement", {}, {**browser, "Origin": "https://other.example.test"}, 401)
        start_response, start = call("StartTotpReplacement", {}, browser)
        reauth_browser = {**browser, "Cookie": browser["Cookie"] + "; wb_totp_replacement_nonce=" +
                         self.cookies_of(start_response)["wb_totp_replacement_nonce"]}
        callback = {"state": start["state"], "code": "admin-code"}
        call("VerifyTotpReplacementIdentity", callback, browser, 401)
        _, reauth = call("VerifyTotpReplacementIdentity", callback, reauth_browser)
        challenge = reauth["challenge"]
        call("VerifyTotpReplacementIdentity", callback, reauth_browser, 401)
        old_code = totp_code(old_secret, now)
        call("VerifyTotp", {"challenge": challenge, "code": old_code}, status=401)
        _, pending = call("BeginTotpReplacement", {"challenge": challenge}, browser)
        call("BeginTotpReplacement", {"challenge": challenge}, browser, 401)
        call("ConfirmTotpReplacement", {"ticket": "wrong"}, browser, 401)
        current_login = login_challenge()
        second_login, _ = call("VerifyTotp", {"challenge": current_login, "code": totp_code(old_secret, now + 30)})
        other = self.cookies_of(second_login)
        device = {"ticket": pending["ticket"]}
        call("ConfirmTotpReplacement", device, {
            "Cookie": f"wb_session={other['wb_session']}",
            "X-CSRF-Token": other["XSRF-TOKEN"], "Origin": origin,
        }, 401)
        confirmed, _ = call("ConfirmTotpReplacement", device, browser)
        request_id = confirmed.getheader("X-Request-Id")
        self.assertTrue(request_id)
        call("ConfirmTotpReplacement", device, browser, 401)
        response, audit = self.request("POST", "/api/admin/v1/AuditService/ListEvents",
                                       {"requestId": request_id}, browser)
        self.assertEqual(response.status, 200)
        matches = audit["data"]["items"]
        self.assertEqual([(
            event["requestId"], event["actorUserId"], event["method"], event["outcome"]
        ) for event in matches], [
            (request_id, "admin", "AUDIT_METHOD_CONFIRM_TOTP_REPLACEMENT", "AUDIT_OUTCOME_SUCCEEDED")
        ])
        current_login = login_challenge()
        call("VerifyTotp", {"challenge": current_login, "code": totp_code(old_secret, now + 30)}, status=401)
        call("VerifyTotp", {"challenge": current_login, "code": totp_code(pending["secret"], now)})

    def test_should_repreview_a_mismatched_review_without_applying_it(self):
        self.start_server(REVIEW_CONFIRMATION="true", RATE_LIMIT="1000")
        _, admin = self.login("admin-code")
        auth = {"Cookie": f"wb_session={admin['wb_session']}", "X-CSRF-Token": admin["XSRF-TOKEN"],
                "Origin": "https://admin.example.test"}

        def post(method, body, headers=None, status=200):
            response, result = self.request("POST", "/api/admin/v1/" + method, body, headers)
            self.assertEqual(response.status, status, result.get("msg"))
            return response, result

        response, start = post("AuthService/StartLogin", {"purpose": "APPLY"})
        _, identity = post("AuthService/CompleteEnterpriseLogin",
            {"state": start["data"]["state"], "code": "fixture-code"},
            {"Cookie": "wb_login_nonce=" + self.cookies_of(response)["wb_login_nonce"]})
        _, created = post("AccessService/Apply", {"applicationProof": identity["data"]["applicationProof"],
                                                  "displayName": "Preview applicant"})
        target = {"applicationId": created["data"]["applicationId"]}
        approve = {**target, "expectedRevision": "1", "decision": "APPROVE", "roleId": "viewer"}
        _, preview = post("AccessService/Review", approve, auth, 409)
        self.assertEqual(preview["code"], 40901)
        self.assertEqual(preview["data"]["diff"]["after"]["roleId"], "viewer")
        reject = {**target, "expectedRevision": "1", "decision": "REJECT",
                  "confirmationToken": preview["data"]["confirmationToken"]}
        _, retry = post("AccessService/Review", reject, auth, 409)
        self.assertEqual(retry["code"], 40901)
        self.assertEqual(retry["data"]["diff"]["after"]["status"], "REJECTED")
        _, pending = post("AccessService/GetApplication", target, auth)
        self.assertEqual(pending["data"]["status"], "PENDING")
        reject["confirmationToken"] = retry["data"]["confirmationToken"]
        _, result = post("AccessService/Review", reject, auth)
        self.assertEqual(result["data"]["status"], "REJECTED")
        _, conflict = post("AccessService/Review", reject, auth, 409)
        self.assertEqual(conflict["code"], 40902)
        _, users = post("IamService/ListUsers", {}, auth)
        self.assertNotIn("Preview applicant", [row["displayName"] for row in users["data"]["items"]])

    def test_should_enforce_explicit_grant_scope_on_role_assignment_and_approval(self):
        self.start_server(SENSITIVE_CONFIRMATION="true")
        _, admin = self.login("admin-code")
        _, reviewer = self.login("reviewer-code")
        def credentials(cookies):
            return {"Cookie": f"wb_session={cookies['wb_session']}", "X-CSRF-Token": cookies["XSRF-TOKEN"],
                    "Origin": "https://admin.example.test"}
        admin_browser, reviewer_browser = credentials(admin), credentials(reviewer)
        def call(path, payload, browser, expected):
            response, result = self.request("POST", "/api/admin/v1/" + path, payload, browser)
            self.assertEqual(response.status, expected, (result or {}).get("msg"))
            return result["data"]
        policy = {"operation": "SET_ROLE_PERMISSIONS", "ttlSeconds": 120, "required": False, "expectedRevision": "1"}
        call("SecurityService/SetStepUpPolicy", policy, admin_browser, 200)
        write = {"roleId": "reviewer", "expectedRevision": "1",
                 "permissions": ["access:review", "user:read", "role:read", "user:role:assign"],
                 "grantScope": {"roleIds": []}}
        preview = call("IamService/SetRolePermissions", write, admin_browser, 409)
        self.assertEqual(preview["diff"]["after"]["grantScope"], {"roleIds": []})
        write["confirmationToken"] = preview["confirmationToken"]
        call("IamService/SetRolePermissions", write, admin_browser, 200)
        response, denied = self.request("POST", "/api/admin/v1/IamService/AssignRole",
            {"userId": "admin_reviewer", "roleId": "viewer", "expectedRevision": "1"}, reviewer_browser)
        self.assertEqual((response.status, denied["code"]), (403, 40302))
        nonce_response, start = self.request("POST", "/api/admin/v1/AuthService/StartLogin", {"purpose": "APPLY"})
        nonce = self.cookies_of(nonce_response)["wb_login_nonce"]
        _, read = self.request("POST", "/api/admin/v1/AuthService/CompleteEnterpriseLogin",
            {"state": start["data"]["state"], "code": "fixture-code"}, {"Cookie": f"wb_login_nonce={nonce}"})
        _, application = self.request("POST", "/api/admin/v1/AccessService/Apply",
            {"applicationProof": read["data"]["applicationProof"], "displayName": "Scope Fixture"})
        response, denied = self.request("POST", "/api/admin/v1/AccessService/Review",
            {"applicationId": application["data"]["applicationId"], "decision": "APPROVE", "roleId": "viewer",
             "expectedRevision": "1"}, reviewer_browser)
        self.assertEqual((response.status, denied["code"]), (403, 40302))
        _, result = self.request("POST", "/api/admin/v1/AuditService/ListEvents",
                                 {"requestId": response.getheader("X-Request-Id")}, admin_browser)
        self.assertEqual([(row["actorUserId"], row["businessCode"]) for row in result["data"]["items"]],
                         [("admin_reviewer", 40302)])

    def test_should_apply_a_role_rpc_allowlist_on_authenticated_requests(self):
        self.start_server(SENSITIVE_CONFIRMATION="false")
        _, admin = self.login("admin-code")
        def session(cookies):
            return {"Cookie": f"wb_session={cookies['wb_session']}", "X-CSRF-Token": cookies["XSRF-TOKEN"],
                    "Origin": "https://admin.example.test"}
        response, _ = self.request("POST", "/api/admin/v1/SecurityService/SetStepUpPolicy",
            {"operation": "SET_ROLE_PERMISSIONS", "required": False, "ttlSeconds": 120, "expectedRevision": "1"},
            session(admin))
        self.assertEqual(response.status, 200)
        response, written = self.request("POST", "/api/admin/v1/IamService/SetRolePermissions", {
            "roleId": "reviewer", "permissions": ["access:review", "role:read", "user:read", "user:role:assign"],
            "expectedRevision": "1", "rpcScope": {"rpcNames": ["IamService/ListRoles"]},
        }, session(admin))
        self.assertEqual(response.status, 200, (written or {}).get("msg"))
        _, reviewer = self.login("reviewer-code")
        response, denied = self.request("POST", "/api/admin/v1/IamService/ListUsers", {}, session(reviewer))
        self.assertEqual((response.status, denied["code"]), (403, 40302))
        response, _ = self.request("POST", "/api/admin/v1/IamService/ListRoles", {}, session(reviewer))
        self.assertEqual(response.status, 200)
        response, _ = self.request("GET", "/api/admin/v1/session", headers=session(reviewer))
        self.assertEqual(response.status, 200)
        response, _ = self.request("POST", "/api/admin/v1/AuthService/Logout", {}, session(reviewer))
        self.assertEqual(response.status, 200)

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

    def test_should_track_latest_application_and_protect_existing_accounts(self):
        self.start_server(SENSITIVE_CONFIRMATION="false", RATE_LIMIT="1000")
        _, admin = self.login("admin-code")
        auth = {"Cookie": f"wb_session={admin['wb_session']}", "X-CSRF-Token": admin["XSRF-TOKEN"],
                "Origin": "https://admin.example.test"}

        def post(rpc, payload, headers=None, status=200):
            response, result = self.request("POST", "/api/admin/v1/" + rpc, payload, headers)
            self.assertEqual(response.status, status, result.get("msg"))
            return response, result

        def proof():
            response, start = post("AuthService/StartLogin", {"purpose": "APPLY"})
            nonce = self.cookies_of(response)["wb_login_nonce"]
            _, result = post("AuthService/CompleteEnterpriseLogin",
                {"state": start["data"]["state"], "code": "fixture-code"}, {"Cookie": f"wb_login_nonce={nonce}"})
            return result["data"]["applicationProof"]

        def apply(status=200):
            _, result = post("AccessService/Apply", {"applicationProof": proof(), "displayName": "Latest"}, status=status)
            if status == 409:
                self.assertEqual(result["code"], 40902)
                return None
            return result["data"]["applicationId"]

        first = apply()
        self.assertEqual(apply(), first)
        post("AccessService/Review", {"applicationId": first, "decision": "REJECT", "expectedRevision": "1"}, auth)
        second = apply()
        self.assertNotEqual(first, second)
        _, latest = post("AccessService/GetApplication", {"applicationProof": proof()})
        self.assertEqual(latest["data"]["applicationId"], second)
        _, page = post("AccessService/ListApplications", {"pageSize": 1}, auth)
        self.assertEqual(page["data"]["items"][0]["applicationId"], second)
        _, page = post("AccessService/ListApplications", {"pageSize": 1, "pageToken": page["data"]["nextPageToken"]}, auth)
        self.assertEqual(page["data"]["items"][0]["applicationId"], first)
        post("AccessService/Review", {"applicationId": second, "decision": "APPROVE",
              "expectedRevision": "1", "roleId": "viewer"}, auth)
        apply(409)
        _, users = post("IamService/ListUsers", {}, auth)
        user = next(row for row in users["data"]["items"] if row["displayName"] == "Latest")
        self.assertEqual(user["revision"], "2")
        post("IamService/UpdateUser", {"userId": user["userId"], "status": "DISABLED",
              "displayName": "Latest", "expectedRevision": "2"}, auth)
        apply(409)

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

    def test_should_assign_role_without_step_up_or_a_diff_preview(self):
        self.start_server(SENSITIVE_CONFIRMATION="false")
        _, cookies = self.login("admin-code")
        headers = {
            "Cookie": f"wb_session={cookies['wb_session']}",
            "X-CSRF-Token": cookies["XSRF-TOKEN"],
            "Origin": "https://admin.example.test",
        }
        response, assigned = self.request(
            "POST", "/api/admin/v1/IamService/AssignRole",
            {"userId": "admin_reviewer", "roleId": "viewer", "expectedRevision": "1"}, headers,
        )
        self.assertEqual(response.status, 200, assigned)

    def test_should_change_permissions_without_step_up_and_reject_reactivation(self):
        self.start_server(SENSITIVE_CONFIRMATION="false")
        _, cookies = self.login("admin-code")
        headers = {
            "Cookie": f"wb_session={cookies['wb_session']}",
            "X-CSRF-Token": cookies["XSRF-TOKEN"],
            "Origin": "https://admin.example.test",
        }
        operation = {"roleId": "viewer", "permissions": ["user:read", "role:read"], "expectedRevision": "1"}
        write = "/api/admin/v1/IamService/SetRolePermissions"

        security = "/api/admin/v1/SecurityService/"
        response, policy_data = self.request("POST", security + "ListStepUpPolicies", {}, headers)
        self.assertEqual(response.status, 200, policy_data)
        policies = {item["operation"]: item for item in policy_data["data"]["items"]}
        self.assertFalse(any(item["required"] for item in policies.values()))
        policy = {"operation": "SET_ROLE_PERMISSIONS", "ttlSeconds": 45,
                  "expectedRevision": policies["SET_ROLE_PERMISSIONS"]["revision"]}
        response, invalid = self.request("POST", security + "SetStepUpPolicy", policy, headers)
        self.assertEqual(response.status, 400, invalid)
        response, invalid = self.request("POST", security + "SetStepUpPolicy", {**policy, "required": True}, headers)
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

    def test_should_change_default_quota_without_overriding_custom_endpoints(self):
        self.start_server()
        _, admin = self.login("admin-code")
        _, reviewer = self.login("reviewer-code")

        def headers(cookies):
            return {"Cookie": f"wb_session={cookies['wb_session']}", "X-CSRF-Token": cookies["XSRF-TOKEN"],
                    "Origin": "https://admin.example.test"}

        base = "/api/admin/v1/RateLimitService/"
        users = "IamService/ListUsers"
        roles = "IamService/ListRoles"
        _, original = self.request("POST", base + "ListRules", {}, headers(admin))
        self.assertEqual(original["data"]["defaultRule"]["revision"], "0")
        self.assertEqual(self.request("POST", base + "SetRule", {
            "endpoint": users, "maxRequests": 2, "windowSeconds": 120, "expectedRevision": "0",
        }, headers(admin))[0].status, 200)

        updated = {"maxRequests": 5, "windowSeconds": 120, "expectedRevision": "0"}
        self.assertEqual(self.request("POST", base + "SetDefaultRule", updated, headers(reviewer))[0].status, 403)
        self.assertEqual(self.request("POST", base + "SetDefaultRule", updated, {
            "Cookie": f"wb_session={admin['wb_session']}", "Origin": "https://admin.example.test",
        })[0].status, 401)
        response, saved = self.request("POST", base + "SetDefaultRule", updated, headers(admin))
        self.assertEqual(response.status, 200, saved)
        self.assertEqual(saved["data"], {"maxRequests": 5, "windowSeconds": 120, "revision": "1"})
        self.assertEqual(self.request("POST", base + "SetDefaultRule", updated, headers(admin))[0].status, 409)
        self.assertEqual(self.request("POST", base + "SetDefaultRule",
            {**updated, "maxRequests": 0, "expectedRevision": "1"}, headers(admin))[0].status, 400)

        _, listing = self.request("POST", base + "ListRules", {}, headers(admin))
        self.assertEqual(listing["data"]["defaultRule"], saved["data"])
        by_endpoint = {row["endpoint"]: row for row in listing["data"]["items"]}
        self.assertEqual((by_endpoint[users]["maxRequests"], by_endpoint[users]["inherited"]), (2, False))
        self.assertEqual((by_endpoint[roles]["maxRequests"], by_endpoint[roles]["inherited"]), (5, True))
        _, restored = self.request("POST", base + "SetRule",
            {"endpoint": users, "expectedRevision": "1", "resetToDefault": True}, headers(admin))
        self.assertEqual((restored["data"]["maxRequests"], restored["data"]["inherited"]), (5, True))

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

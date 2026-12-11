"""Protobuf (PB) wire smoke checks for the WearBase v0.1 admin API.

Runs the real Volo-HTTP binary with in-memory drivers (no PostgreSQL/Redis) and
drives the approved contract's PB path over the wire at `/pb/admin/v1/{Service}/
{Method}`. The body is a serialized `wearbase.admin.v1` message; a success returns
the serialized response message (or a `google.rpc.Status` with a typed
`BusinessError` detail on failure). Verifies success, 401/403/409/429, the
request id, session metadata (cookies), and the typed error detail.

The messages are simple enough to encode/decode by hand, so no protoc-generated
bindings are required.
"""

import base64
import hashlib
import hmac
import http.client
import os
import struct
import subprocess
import sys
import tempfile
import time
import unittest
from http.cookies import SimpleCookie
from pathlib import Path


BINARY = Path(sys.argv.pop(1)).resolve()


# ── Minimal protobuf wire codec ──────────────────────────────────────────────

def varint(value):
    value &= (1 << 64) - 1
    out = bytearray()
    while True:
        bits = value & 0x7F
        value >>= 7
        if value:
            out.append(bits | 0x80)
        else:
            out.append(bits)
            return bytes(out)


def tag_varint(num, value):
    return varint((num << 3) | 0) + varint(value)


def tag_bytes(num, data):
    return varint((num << 3) | 2) + varint(len(data)) + data


def message(fields):
    return b"".join(fields)


def parse_varint(data, pos):
    value = 0
    shift = 0
    while True:
        byte = data[pos]
        pos += 1
        value |= (byte & 0x7F) << shift
        if not byte & 0x80:
            return value, pos
        shift += 7


def parse(data):
    """Parses a message into a list of (field_number, wire_type, value)."""
    fields = []
    pos = 0
    while pos < len(data):
        key, pos = parse_varint(data, pos)
        num = key >> 3
        wire = key & 0x7
        if wire == 0:
            value, pos = parse_varint(data, pos)
        elif wire == 2:
            length, pos = parse_varint(data, pos)
            value = data[pos:pos + length]
            pos += length
        elif wire == 1:
            value = data[pos:pos + 8]
            pos += 8
        elif wire == 5:
            value = data[pos:pos + 4]
            pos += 4
        else:
            raise ValueError(f"unsupported wire type {wire}")
        fields.append((num, wire, value))
    return fields


def str_fields(fields, num):
    return [value for n, _, value in fields if n == num]


def varint_fields(fields, num):
    return [value for n, _, value in fields if n == num]


def first_str(fields, num, default=None):
    values = str_fields(fields, num)
    return values[0].decode() if values else default


def first_varint(fields, num, default=None):
    values = varint_fields(fields, num)
    return values[0] if values else default


def totp_code(secret_b32, now):
    """RFC 6238 TOTP (SHA-1, 6 digits, 30s) for an unpadded base32 secret."""
    padded = secret_b32 + "=" * ((8 - len(secret_b32) % 8) % 8)
    key = base64.b32decode(padded)
    counter = int(now) // 30
    digest = hmac.new(key, struct.pack(">Q", counter), hashlib.sha1).digest()
    offset = digest[-1] & 0x0F
    code = (struct.unpack(">I", digest[offset:offset + 4])[0] & 0x7FFFFFFF) % 1_000_000
    return f"{code:06d}"


class PbApiTest(unittest.TestCase):
    def start_server(self, rate_limit=1000):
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
            "RATE_LIMIT": str(rate_limit),
        }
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

    def request(self, method, route, body=b"", headers=None, *, chunked=False):
        connection = http.client.HTTPConnection(*self.address, timeout=8)
        self.addCleanup(connection.close)
        payload = iter((body,)) if chunked else body
        connection.request(method, route, body=payload, headers=headers or {})
        response = connection.getresponse()
        raw = response.read()
        return response, raw

    def cookies_of(self, response):
        jar = SimpleCookie()
        for name, value in response.getheaders():
            if name.lower() == "set-cookie":
                jar.load(value)
        return {key: morsel.value for key, morsel in jar.items()}

    def set_cookies_of(self, response):
        """Returns the raw Set-Cookie directives, one per header."""
        return [
            value
            for name, value in response.getheaders()
            if name.lower() == "set-cookie"
        ]

    def start_login(self, purpose):
        request = message([tag_varint(1, purpose)])
        response, raw = self.request("POST", "/pb/admin/v1/AuthService/StartLogin", request)
        self.assertEqual(response.status, 200)
        fields = parse(raw)
        state = first_str(fields, 2)
        nonce = self.cookies_of(response).get("wb_login_nonce", "")
        self.assertTrue(state)
        self.assertTrue(nonce)
        return state, nonce

    def complete_enterprise_login(self, state, nonce, code):
        request = message([tag_bytes(1, state.encode()), tag_bytes(2, code.encode())])
        response, raw = self.request(
            "POST", "/pb/admin/v1/AuthService/CompleteEnterpriseLogin", request,
            headers={"Cookie": f"wb_login_nonce={nonce}"},
        )
        self.assertEqual(response.status, 200)
        return parse(raw)

    def assert_business_error(self, response, raw, http_status, rpc_code, code, msg):
        self.assertEqual(response.status, http_status, raw[:160])
        self.assertEqual(response.getheader("Content-Type"), "application/x-protobuf")
        self.assertTrue(response.getheader("X-Request-Id"))
        status = parse(raw)
        self.assertEqual(first_varint(status, 1), rpc_code)
        self.assertEqual(first_str(status, 2), msg)
        details = str_fields(status, 3)
        self.assertTrue(details, "google.rpc.Status must contain a WearBase error detail")
        detail = parse(details[0])
        self.assertEqual(first_str(detail, 1), "type.googleapis.com/wearbase.admin.v1.BusinessError")
        business = parse(str_fields(detail, 2)[0])
        self.assertEqual(first_varint(business, 1), code)
        self.assertEqual(first_str(business, 2), msg)
        return business

    def test_should_return_pb_status_for_routing_errors(self):
        self.start_server()
        prefix = "/pb/admin/v1/AuthService/"
        supplied = "client-routing-marker"
        for method, route, http_status, rpc_code in (
            ("POST", prefix + "NoSuchMethod", 404, 5),
            ("GET", prefix + "StartLogin", 405, 12),
        ):
            with self.subTest(method=method, status=http_status):
                response, raw = self.request(method, route, headers={"X-Request-Id": supplied})
                self.assert_business_error(response, raw, http_status, rpc_code, 40401, "not_found")
                if http_status == 405:
                    self.assertEqual(response.getheader("Allow"), "POST")
                self.assertNotEqual(response.getheader("X-Request-Id"), supplied)

    def test_should_limit_pb_request_bodies_to_two_mib(self):
        self.start_server()
        route = "/pb/admin/v1/AuthService/StartLogin"
        headers = {"Content-Type": "application/x-protobuf"}
        purpose = tag_varint(1, 1)  # APPLY
        body_limit = 2 * 1024 * 1024
        # Unknown field 100 has a two-byte tag and a three-byte length at this size.
        padding = bytes(body_limit - len(purpose) - 5)
        body = purpose + tag_bytes(100, padding)
        self.assertEqual(len(body), body_limit)
        response, raw = self.request("POST", route, body, headers)
        self.assertEqual(response.status, 200, raw[:160])

        oversized = purpose + tag_bytes(100, padding + b"\x00")
        expect_headers = {**headers, "Content-Length": str(len(oversized)), "Expect": "100-continue"}
        for request_body, request_headers, chunked in (
            (b"", expect_headers, False),
            (oversized, headers, True),
        ):
            with self.subTest(chunked=chunked):
                response, raw = self.request("POST", route, request_body, request_headers, chunked=chunked)
                business = self.assert_business_error(response, raw, 413, 8, 40001, "invalid_field")
                violations = [parse(field) for field in str_fields(business, 3)]
                self.assertEqual([(first_str(v, 1), first_str(v, 2)) for v in violations], [("body", "too_large")])

    def test_pb_flow_success_and_errors(self):
        self.start_server()

        # ── Apply → Review(approve) ────────────────────────────────────────
        state, nonce = self.start_login(1)  # APPLY
        complete = self.complete_enterprise_login(state, nonce, "fixture-code")
        proof = first_str(complete, 1)
        self.assertEqual(first_str(complete, 2), "测试 A")

        request = message([tag_bytes(1, proof.encode()), tag_bytes(2, "测试 A".encode())])
        response, raw = self.request("POST", "/pb/admin/v1/AccessService/Apply", request)
        self.assertEqual(response.status, 200)
        application_id = first_str(parse(raw), 1)

        reviewer_view, reviewer_cookies = self.login("reviewer-code")
        request = message([
            tag_bytes(1, application_id.encode()),
            tag_varint(2, 1),  # APPROVE
            tag_bytes(3, b"viewer"),
            tag_varint(5, 1),  # expected_revision
        ])
        response, raw = self.request(
            "POST", "/pb/admin/v1/AccessService/Review", request,
            headers={"Cookie": f"wb_session={reviewer_cookies['wb_session']}",
                     "X-CSRF-Token": reviewer_cookies["XSRF-TOKEN"],
                     "Origin": "https://admin.example.test"},
        )
        self.assertEqual(response.status, 200, raw)
        self.assertEqual(first_varint(parse(raw), 2), 1)  # role_assigned

        # ── Login → first TOTP binding → VerifyTotp (success) ───────────────
        state, nonce = self.start_login(2)  # LOGIN
        complete = self.complete_enterprise_login(state, nonce, "fixture-code")
        challenge = first_str(complete, 3)
        self.assertEqual(first_varint(complete, 4), 1)  # totp_binding_required

        request = message([tag_bytes(1, challenge.encode())])
        response, raw = self.request("POST", "/pb/admin/v1/AuthService/BeginTotpBinding", request)
        self.assertEqual(response.status, 200)
        secret = first_str(parse(raw), 1)

        request = message([tag_bytes(1, challenge.encode()),
                           tag_bytes(2, totp_code(secret, time.time()).encode())])
        response, raw = self.request("POST", "/pb/admin/v1/AuthService/VerifyTotp", request)
        self.assertEqual(response.status, 200)
        self.assertIsNotNone(response.getheader("x-request-id"), "request id must be present")
        session = parse(raw)
        self.assertEqual(first_str(session, 2), "uA")
        self.assertEqual(str_fields(session, 3), [b"user:read"])
        cookies = self.cookies_of(response)
        self.assertIn("wb_session", cookies, "session credential cookie must be issued")
        self.assertIn("XSRF-TOKEN", cookies, "csrf cookie must be issued")
        session_token = cookies["wb_session"]
        csrf_token = cookies["XSRF-TOKEN"]

        # ── 401: GetSession without a session credential ──────────────────
        response, raw = self.request("POST", "/pb/admin/v1/AuthService/GetSession", b"")
        self.assertEqual(response.status, 401)
        status = parse(raw)
        self.assertEqual(first_varint(status, 1), 16)  # UNAUTHENTICATED
        # Decode the BusinessError detail from google.rpc.Status.details[0].
        any_fields = parse(str_fields(status, 3)[0])
        business = parse(str_fields(any_fields, 2)[0])
        self.assertEqual(first_varint(business, 1), 40101)
        self.assertEqual(first_str(business, 2), "unauthenticated")

        # ── 403: viewer writes role permissions ────────────────────────────
        request = message([
            tag_bytes(1, b"viewer"),
            tag_varint(3, 1),
        ])
        response, raw = self.request(
            "POST", "/pb/admin/v1/IamService/SetRolePermissions", request,
            headers={"Cookie": f"wb_session={session_token}",
                     "X-CSRF-Token": csrf_token,
                     "Origin": "https://admin.example.test"},
        )
        self.assertEqual(response.status, 403)
        status = parse(raw)
        self.assertEqual(first_varint(status, 1), 7)  # PERMISSION_DENIED
        business = parse(str_fields(parse(str_fields(status, 3)[0]), 2)[0])
        self.assertEqual(first_varint(business, 1), 40302)
        self.assertEqual(first_str(business, 2), "permission_denied")

        # ── 409: admin writes without a confirmation ───────────────────────
        admin_view, admin_cookies = self.login("admin-code")
        request = message([
            tag_bytes(1, b"viewer"),
            tag_bytes(2, b"user:read"),
            tag_varint(3, 1),
        ])
        response, raw = self.request(
            "POST", "/pb/admin/v1/IamService/SetRolePermissions", request,
            headers={"Cookie": f"wb_session={admin_cookies['wb_session']}",
                     "X-CSRF-Token": admin_cookies["XSRF-TOKEN"],
                     "Origin": "https://admin.example.test"},
        )
        self.assertEqual(response.status, 409)
        status = parse(raw)
        self.assertEqual(first_varint(status, 1), 9)  # FAILED_PRECONDITION
        business = parse(str_fields(parse(str_fields(status, 3)[0]), 2)[0])
        self.assertEqual(first_varint(business, 1), 40901)
        self.assertEqual(first_str(business, 2), "confirmation_required")
        # The typed confirmation detail carries a non-empty token, expiry, and
        # the same visible diff as the HTTP envelope.
        confirmation = parse(str_fields(business, 4)[0])
        confirmation_token = first_str(confirmation, 1)
        self.assertTrue(confirmation_token, "confirmation token must be present")
        self.assertTrue(first_str(confirmation, 2), "confirmation expiry must be present")
        diff = parse(str_fields(confirmation, 3)[0])
        self.assertEqual(first_str(diff, 1), "viewer")
        self.assertIn("user:read", first_str(diff, 2))

        # Confirming the preview commits the change and bumps the revision.
        request = message([
            tag_bytes(1, b"viewer"),
            tag_bytes(2, b"user:read"),
            tag_varint(3, 1),
            tag_bytes(4, confirmation_token.encode()),
        ])
        response, raw = self.request(
            "POST", "/pb/admin/v1/IamService/SetRolePermissions", request,
            headers={"Cookie": f"wb_session={admin_cookies['wb_session']}",
                     "X-CSRF-Token": admin_cookies["XSRF-TOKEN"],
                     "Origin": "https://admin.example.test"},
        )
        self.assertEqual(response.status, 403, raw)
        status = parse(raw)
        self.assertEqual(first_varint(status, 1), 9)
        business = parse(str_fields(parse(str_fields(status, 3)[0]), 2)[0])
        self.assertEqual(first_varint(business, 1), 40303)
        admin_headers = {"Cookie": f"wb_session={admin_cookies['wb_session']}",
                         "X-CSRF-Token": admin_cookies["XSRF-TOKEN"],
                         "Origin": "https://admin.example.test"}
        response, raw = self.request(
            "POST", "/pb/admin/v1/SecurityService/ListStepUpPolicies", b"", headers=admin_headers)
        self.assertEqual(response.status, 200, raw)
        operations = [first_varint(parse(item), 1) for item in str_fields(parse(raw), 1)]
        self.assertEqual(operations, [1, 2, 3, 4, 5, 6, 7, 8, 9])
        policy = message([tag_varint(1, 2), tag_varint(2, 0), tag_varint(3, 120), tag_varint(4, 1)])
        response, raw = self.request(
            "POST", "/pb/admin/v1/SecurityService/SetStepUpPolicy", policy, headers=admin_headers)
        self.assertEqual(response.status, 200, raw)
        self.assertEqual(first_varint(parse(raw), 4), 2)
        response, raw = self.request(
            "POST", "/pb/admin/v1/IamService/SetRolePermissions", request, headers=admin_headers)
        self.assertEqual(response.status, 200, raw)
        self.assertEqual(first_varint(parse(raw), 1), 2)  # revision

        # A stale confirmation against the old revision maps to ABORTED/40902,
        # matching the HTTP/JSON business code.
        request = message([
            tag_bytes(1, b"viewer"),
            tag_bytes(2, b"user:read"),
            tag_varint(3, 1),
            tag_bytes(4, b"expired-token"),
        ])
        response, raw = self.request(
            "POST", "/pb/admin/v1/IamService/SetRolePermissions", request,
            headers={"Cookie": f"wb_session={admin_cookies['wb_session']}",
                     "X-CSRF-Token": admin_cookies["XSRF-TOKEN"],
                     "Origin": "https://admin.example.test"},
        )
        self.assertEqual(response.status, 409, raw)
        status = parse(raw)
        self.assertEqual(first_varint(status, 1), 10)  # ABORTED
        business = parse(str_fields(parse(str_fields(status, 3)[0]), 2)[0])
        self.assertEqual(first_varint(business, 1), 40902)
        self.assertEqual(first_str(business, 2), "revision_conflict")

        # ── A failed logout must not delete the client cookies ─────────────
        # A CSRF mismatch aborts before revocation; the live credential is kept
        # so the client can retry rather than being logged out locally while the
        # server session is still valid.
        response, raw = self.request(
            "POST", "/pb/admin/v1/AuthService/Logout", b"",
            headers={"Cookie": f"wb_session={session_token}",
                     "X-CSRF-Token": "wrong-csrf",
                     "Origin": "https://admin.example.test"},
        )
        self.assertEqual(response.status, 401, raw)
        self.assertEqual(
            self.set_cookies_of(response), [],
            "a failed logout must not send cookie deletions",
        )
        response, raw = self.request(
            "POST", "/pb/admin/v1/AuthService/GetSession", b"",
            headers={"Cookie": f"wb_session={session_token}"},
        )
        self.assertEqual(response.status, 200, "failed logout must keep the session live")

        # ── Logout revokes the session and clears both client cookies ───────
        response, raw = self.request(
            "POST", "/pb/admin/v1/AuthService/Logout", b"",
            headers={"Cookie": f"wb_session={session_token}",
                     "X-CSRF-Token": csrf_token,
                     "Origin": "https://admin.example.test"},
        )
        self.assertEqual(response.status, 200)
        deletions = SimpleCookie()
        for directive in self.set_cookies_of(response):
            deletions.load(directive)
        self.assertIn("wb_session", deletions, "session cookie deletion is required")
        self.assertIn("XSRF-TOKEN", deletions, "CSRF cookie deletion is required")
        for name in ("wb_session", "XSRF-TOKEN"):
            self.assertEqual(deletions[name].value, "", f"{name} must be emptied")
            self.assertEqual(deletions[name]["path"], "/", f"{name} must match the issued path")
            self.assertEqual(
                deletions[name]["max-age"], "0",
                f"{name} must expire immediately",
            )
        self.assertEqual(deletions["wb_session"]["path"], "/")
        self.assertEqual(deletions["wb_session"]["samesite"], "Lax")
        self.assertEqual(deletions["XSRF-TOKEN"]["samesite"], "Lax")
        self.assertIn(
            "HttpOnly",
            [part.strip() for part in str(deletions["wb_session"]).split(";")],
            "session deletion must keep HttpOnly",
        )
        self.assertNotIn(
            "HttpOnly",
            [part.strip() for part in str(deletions["XSRF-TOKEN"]).split(";")],
            "CSRF deletion must match the readable cookie scope",
        )

        response, raw = self.request(
            "POST", "/pb/admin/v1/AuthService/GetSession", b"",
            headers={"Cookie": f"wb_session={session_token}"},
        )
        self.assertEqual(response.status, 401)

        # Replaying the revoked credential's logout is also a failure and must
        # not send deletions for a session the server no longer owns.
        response, raw = self.request(
            "POST", "/pb/admin/v1/AuthService/Logout", b"",
            headers={"Cookie": f"wb_session={session_token}",
                     "X-CSRF-Token": csrf_token,
                     "Origin": "https://admin.example.test"},
        )
        self.assertEqual(response.status, 401)
        self.assertEqual(
            self.set_cookies_of(response), [],
            "a failed revocation must not claim client-side cleanup",
        )

    def login(self, subject_code):
        state, nonce = self.start_login(2)
        complete = self.complete_enterprise_login(state, nonce, subject_code)
        challenge = first_str(complete, 3)
        request = message([tag_bytes(1, challenge.encode())])
        response, raw = self.request("POST", "/pb/admin/v1/AuthService/BeginTotpBinding", request)
        secret = first_str(parse(raw), 1)
        request = message([tag_bytes(1, challenge.encode()),
                           tag_bytes(2, totp_code(secret, time.time()).encode())])
        response, raw = self.request("POST", "/pb/admin/v1/AuthService/VerifyTotp", request)
        self.assertEqual(response.status, 200, raw)
        return parse(raw), self.cookies_of(response)

    def test_pb_rate_limit(self):
        self.start_server(rate_limit=2)

        # Two allowed requests exhaust the inherited interface bucket.
        for _ in range(2):
            self.start_login(1)  # APPLY

        # The third request is denied with the typed rate-limit detail.
        response, raw = self.request(
            "POST", "/pb/admin/v1/AuthService/StartLogin",
            message([tag_varint(1, 1)]),
        )
        self.assertEqual(response.status, 429)
        self.assertIsNotNone(response.getheader("x-request-id"))
        status = parse(raw)
        self.assertEqual(first_varint(status, 1), 8)  # RESOURCE_EXHAUSTED
        business = parse(str_fields(parse(str_fields(status, 3)[0]), 2)[0])
        self.assertEqual(first_varint(business, 1), 42901)
        self.assertEqual(first_str(business, 2), "rate_limited")
        rate_limit = parse(str_fields(business, 5)[0])
        self.assertEqual(first_str(rate_limit, 2), "ENDPOINT")
        retry_after = first_varint(rate_limit, 1)
        self.assertIsNotNone(retry_after, "retry window must be present")
        # The header and the typed detail must come from the same decision.
        self.assertEqual(
            response.getheader("retry-after"),
            str(retry_after),
            "Retry-After must equal the PB typed retryAfterSeconds",
        )


if __name__ == "__main__":
    unittest.main(verbosity=2)

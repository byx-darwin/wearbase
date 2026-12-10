"""Process acceptance for WearBase's AWS SMS and SES sandbox flows.

Run with the path to the built WearBase server. The server uses the isolated
test profile and its integration fixture. This script never contacts AWS.
"""

import json
import time
import unittest

import admin_api


ORIGIN = "https://admin.example.test"
SMS_SUCCESS = "+14254147755"
SMS_FAILURE = "+14254147167"
EMAIL_SUCCESS = "success@simulator.amazonses.com"
EMAIL_FAILURE = "bounce@simulator.amazonses.com"


def session_headers(cookies):
    return {
        "Cookie": f"wb_session={cookies['wb_session']}",
        "X-CSRF-Token": cookies["XSRF-TOKEN"],
        "Origin": ORIGIN,
    }


class IntegrationApiTest(unittest.TestCase):
    start_server = admin_api.AdminApiTest.start_server
    stop_server = admin_api.AdminApiTest.stop_server
    request = admin_api.AdminApiTest.request
    cookies_of = admin_api.AdminApiTest.cookies_of
    login = admin_api.AdminApiTest.login

    def post(self, rpc, body, headers=None, http_status=200, business_code=200):
        response, reply = self.request("POST", f"/api/admin/v1/{rpc}", body, headers)
        self.assertEqual(response.status, http_status, reply)
        self.assertEqual(reply["code"], business_code, reply)
        return response, reply.get("data")

    def bind_admin(self):
        response, start = self.post("AuthService/StartLogin", {"purpose": "LOGIN"})
        nonce = self.cookies_of(response)["wb_login_nonce"]
        _, complete = self.post("AuthService/CompleteEnterpriseLogin", {
            "state": start["state"], "code": "admin-code",
        }, {"Cookie": f"wb_login_nonce={nonce}"})
        challenge = complete["challenge"]
        _, binding = self.post("AuthService/BeginTotpBinding", {"challenge": challenge})
        if time.time() % 30 > 27:
            time.sleep(3)
        instant = time.time()
        secret = binding["secret"]
        response, _ = self.post("AuthService/VerifyTotp", {
            "challenge": challenge,
            "code": admin_api.totp_code(secret, instant - 30),
        })
        return session_headers(self.cookies_of(response)), secret, instant

    def verify_write(self, request, headers, secret, instant):
        _, grant = self.post("SecurityService/VerifyStepUp", {
            "code": admin_api.totp_code(secret, instant),
            "integrationConfig": request,
        }, headers)
        token = grant["stepUpToken"]
        self.assertTrue(token)
        return token

    def save_template(self, provider, name, headers, **attributes):
        _, template = self.post("NotificationService/SaveTemplate", {
            "expectedRevision": "0",
            "template": {"provider": provider, "templateId": name,
                         "variables": ["name"], **attributes},
        }, headers)
        self.assertEqual(str(template["revision"]), "1")
        return template

    def assert_terminal_sandbox_result(self, request, expected_status, headers):
        _, submitted = self.post("NotificationService/SendTest", request, headers)
        self.assertEqual(submitted["status"], "PENDING")
        self.assertEqual(submitted["operation"], "SEND")
        self.assertNotIn(request["target"], json.dumps(submitted))
        record = submitted["recordId"]
        self.assertTrue(record)
        for _attempt in range(12):
            _, result = self.post("NotificationService/GetResult", {"recordId": record}, headers)
            if result["status"] != "PENDING":
                break
            time.sleep(0.025)
        self.assertEqual(result["recordId"], record)
        self.assertEqual(result["provider"], request["provider"])
        self.assertEqual(result["status"], expected_status)
        self.assertNotIn(request["target"], json.dumps(result))
        if expected_status == "FAILED":
            self.assertTrue(result["failureReason"])
        response, raw = pb_api.PbApiTest.request(
            self, "POST", "/pb/admin/v1/NotificationService/GetResult",
            pb_api.tag_bytes(1, record.encode()), {**headers, "Content-Type": "application/x-protobuf"},
        )
        self.assertEqual(response.status, 200)
        pb_result = pb_api.parse(raw)
        self.assertEqual(pb_api.first_str(pb_result, 1), record)
        self.assertEqual(pb_api.first_str(pb_result, 4), expected_status)
        self.assertEqual(pb_api.first_str(pb_result, 6), result.get("failureReason"))
        return record

    def test_should_configure_render_and_verify_both_provider_simulators(self):
        self.start_server(WEARBASE_INTEGRATION_FIXTURES="true", RATE_LIMIT="1000")
        headers, secret, instant = self.bind_admin()

        sms = {"provider": "AWS_SMS", "credentialRef": "fixture", "expectedRevision": "0"}
        email = {**sms, "provider": "AMAZON_SES"}
        route = "NotificationService/SetChannelConfig"
        _, initial = self.post("NotificationService/GetChannelConfig", {"provider": "AWS_SMS"}, headers)
        self.assertIn("fixture", initial["credentialRefs"])
        self.post(route, sms, headers, http_status=403, business_code=40303)
        sms_token = self.verify_write(sms, headers, secret, instant)
        self.post(route, {**email, "stepUpToken": sms_token}, headers,
                  http_status=403, business_code=40303)
        response, saved = self.post(route, {**sms, "stepUpToken": sms_token}, headers)
        self.assertEqual(saved["credentialRef"], "fixture")
        self.assertEqual(str(saved["revision"]), "1")
        _, audit = self.post("AuditService/ListEvents", {
            "requestId": response.getheader("X-Request-Id"),
        }, headers)
        self.assertEqual(len(audit["items"]), 1)
        self.assertEqual(audit["items"][0]["method"], "AUDIT_METHOD_SET_NOTIFICATION_CONFIG")
        self.assertEqual(audit["items"][0]["outcome"], "AUDIT_OUTCOME_SUCCEEDED")
        self.assertNotIn(sms_token, json.dumps(audit))

        email_token = self.verify_write(email, headers, secret, instant + 30)
        _, saved = self.post(route, {**email, "stepUpToken": email_token}, headers)
        self.assertEqual(str(saved["revision"]), "1")

        self.save_template("AWS_SMS", "sms-test", headers, text="Hello {{name}}")
        self.save_template("AMAZON_SES", "mail-test", headers,
                           subject="Hello {{name}}", text="Hello {{name}}", html="<b>{{name}}</b>")
        sms_data = {"provider": "AWS_SMS", "templateId": "sms-test", "variables": {"name": "<Ada&>"}}
        email_data = {**sms_data, "provider": "AMAZON_SES", "templateId": "mail-test"}
        _, sms_preview = self.post("NotificationService/PreviewTemplate", sms_data, headers)
        self.assertEqual(sms_preview["text"], "Hello <Ada&>")
        _, email_preview = self.post("NotificationService/PreviewTemplate", email_data, headers)
        self.assertEqual(email_preview["subject"], "Hello <Ada&>")
        self.assertEqual(email_preview["text"], "Hello <Ada&>")
        self.assertEqual(email_preview["html"], "<b>&lt;Ada&amp;&gt;</b>")

        self.post("NotificationService/PreviewTemplate", {**email_data, "variables": {}}, headers,
                  http_status=400, business_code=40001)
        self.post("NotificationService/PreviewTemplate", {**email_data, "variables": {"name": "Ada", "extra": "x"}},
                  headers, http_status=400, business_code=40001)
        _, mismatch = self.post("NotificationService/PreviewTemplate",
                                {**email_data, "templateId": "sms-test"}, headers,
                                http_status=400, business_code=40001)
        self.assertEqual(mismatch["fields"], [{"field": "templateId", "reason": "unknown_for_channel"}])

        invalid_target = "recipient@example.invalid"
        self.post("NotificationService/SendTest", {**email_data, "target": invalid_target}, headers,
                  http_status=400, business_code=40001)
        self.post("NotificationService/SendTest", {**sms_data, "target": "+12065550100"}, headers,
                  http_status=400, business_code=40001)
        pb_request = pb_api.message([
            pb_api.tag_varint(1, 4), pb_api.tag_bytes(2, b"mail-test"),
            pb_api.tag_bytes(3, invalid_target.encode()),
            pb_api.tag_bytes(4, pb_api.message([pb_api.tag_bytes(1, b"name"), pb_api.tag_bytes(2, b"Ada")])),
        ])
        pb_headers = {**headers, "Content-Type": "application/x-protobuf"}
        response, raw = pb_api.PbApiTest.request(
            self, "POST", "/pb/admin/v1/NotificationService/SendTest", pb_request, pb_headers,
        )
        self.assertEqual(response.status, 400)
        status = pb_api.parse(raw)
        business = pb_api.parse(pb_api.str_fields(pb_api.parse(pb_api.str_fields(status, 3)[0]), 2)[0])
        self.assertEqual(pb_api.first_varint(business, 1), 40001)

        live_record = None
        for case, target, expected in (
            (sms_data, SMS_SUCCESS, "SUCCEEDED"), (sms_data, SMS_FAILURE, "FAILED"),
            (email_data, EMAIL_SUCCESS, "SUCCEEDED"), (email_data, EMAIL_FAILURE, "FAILED"),
        ):
            with self.subTest(provider=case["provider"], expected=expected):
                live_record = self.assert_terminal_sandbox_result({**case, "target": target}, expected, headers)

        _, unavailable = self.post("NotificationService/SendTest", {**sms_data, "target": "+14254147970"},
                                  headers, http_status=503, business_code=50301)
        _, recovered = self.post("NotificationService/GetResult", {
            "recordId": unavailable["integrationRecordId"],
        }, headers)
        self.assertEqual(recovered["status"], "SUCCEEDED")

        _, reviewer = self.login("reviewer-code")
        reviewer_headers = session_headers(reviewer)
        self.post("NotificationService/SendTest", {**sms_data, "target": SMS_SUCCESS}, reviewer_headers,
                  http_status=403, business_code=40302)
        self.post("NotificationService/GetResult", {"recordId": live_record}, reviewer_headers,
                  http_status=403, business_code=40302)

        self.post("RateLimitService/SetRule", {
            "endpoint": "NotificationService/SendTest", "maxRequests": 1,
            "windowSeconds": 60, "expectedRevision": "0",
        }, headers)
        request = {**sms_data, "target": SMS_SUCCESS}
        self.post("NotificationService/SendTest", request, headers)
        response, raw = pb_api.PbApiTest.request(
            self, "POST", "/pb/admin/v1/NotificationService/SendTest", pb_request, pb_headers,
        )
        self.assertEqual(response.status, 429)
        status = pb_api.parse(raw)
        business = pb_api.parse(pb_api.str_fields(pb_api.parse(pb_api.str_fields(status, 3)[0]), 2)[0])
        self.assertEqual(pb_api.first_varint(business, 1), 42901)
        self.assertGreater(int(response.getheader("Retry-After")), 0)


if __name__ == "__main__":
    import pb_api

    admin_api.BINARY = pb_api.BINARY
    unittest.main(verbosity=2)

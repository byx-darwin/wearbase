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

    def test_should_list_active_storage_providers_and_notification_channels(self):
        self.start_server(WEARBASE_INTEGRATION_FIXTURES="true")
        self.post("StorageService/ListProviders", {}, http_status=401, business_code=40101)
        _, cookies = self.login("reviewer-code")
        self.post("NotificationService/ListProviders", {}, session_headers(cookies),
                  http_status=403, business_code=40302)
        headers, _, _ = self.bind_admin()
        _, storage = self.post("StorageService/ListProviders", {}, headers)
        _, notifications = self.post("NotificationService/ListProviders", {}, headers)
        self.assertEqual(storage, {"providers": ["OSS", "COS"]})
        self.assertEqual(notifications, {"providers": ["ALIYUN_SMS", "TENCENT_SMS", "SMTP"]})

    def test_should_fail_closed_for_sms_challenges_outside_local_carrier_fixture(self):
        self.start_server(RATE_LIMIT="1000")
        headers, _, _ = self.bind_admin()
        _, scenes = self.post("NotificationService/ListSmsScenes", {}, headers)
        self.assertFalse(scenes.get("fixtureTestsAvailable"))
        self.post("NotificationService/StartSmsSceneTest", {}, headers, http_status=503, business_code=50301)
        self.post("NotificationService/VerifySmsSceneTest", {}, headers, http_status=503, business_code=50301)

    def test_should_protect_fixture_sms_challenges_and_enforce_resend_cooldown(self):
        self.start_server(WEARBASE_INTEGRATION_FIXTURES="true", RATE_LIMIT="1000")
        start = "NotificationService/StartSmsSceneTest"
        check = "NotificationService/VerifySmsSceneTest"
        self.post(start, {}, http_status=401, business_code=40101)
        self.post(check, {}, http_status=401, business_code=40101)
        headers, secret, instant = self.bind_admin()
        update = {"provider": "ALIYUN_SMS", "credentialRef": "fixture", "expectedRevision": "0"}
        grant = self.verify_write(update, headers, secret, instant)
        self.post("NotificationService/SetChannelConfig", {**update, "stepUpToken": grant}, headers)
        self.post("NotificationService/SaveTemplate", {"expectedRevision": "0", "template": {
            "provider": "ALIYUN_SMS", "templateId": "otp", "providerTemplateId": "SMS_123456",
            "text": "验证码 {{code}}", "variables": ["code"],
        }}, headers)
        _, scene = self.post("NotificationService/SaveSmsScene", {"expectedRevision": "0", "scene": {
            "name": "登录验证", "provider": "ALIYUN_SMS", "templateId": "otp",
            "ttlSeconds": 300, "resendSeconds": 60, "maxAttempts": 2,
        }}, headers)
        target = {"sceneId": scene["id"], "target": "13800000000"}
        self.post(start, {**target, "target": "13800000001"}, headers, http_status=400, business_code=40001)
        _, challenge = self.post(start, target, headers)
        self.assertEqual(set(challenge), {"challengeId", "expiresAt", "resendAt"})
        self.assertRegex(challenge["challengeId"], r"^[0-9a-f]{32}$")
        response, _ = self.post(start, {**target, "target": "+8613800000000"},
                                headers, http_status=429, business_code=42901)
        self.assertGreater(int(response.getheader("Retry-After")), 0)
        self.post(check, {"sceneId": scene["id"], "challengeId": challenge["challengeId"], "code": "non-code"},
                  headers, http_status=400, business_code=40001)

    def test_should_persist_sms_scene_metadata_with_eligible_template_and_audit(self):
        self.start_server(WEARBASE_INTEGRATION_FIXTURES="true", RATE_LIMIT="1000")
        headers, _, _ = self.bind_admin()
        self.post("NotificationService/ListSmsScenes", {}, http_status=401, business_code=40101)
        _, reviewer = self.login("reviewer-code")
        self.post("NotificationService/ListSmsScenes", {}, session_headers(reviewer),
                  http_status=403, business_code=40302)

        payload = {"expectedRevision": "0", "scene": {"name": "登录验证", "provider": "ALIYUN_SMS",
                   "templateId": "account-otp", "ttlSeconds": 300, "resendSeconds": 60, "maxAttempts": 5}}
        self.post("NotificationService/SaveSmsScene", payload, headers, http_status=400, business_code=40001)
        _, template = self.post("NotificationService/SaveTemplate", {
            "expectedRevision": "0", "template": {"provider": "ALIYUN_SMS", "templateId": "account-otp",
                "providerTemplateId": "SMS_123456", "text": "验证码是 {{code}}", "variables": ["code"]},
        }, headers)
        response, scene = self.post("NotificationService/SaveSmsScene", payload, headers)
        self.assertRegex(scene["id"], r"^[0-9a-f]{32}$")
        self.assertEqual(int(scene["revision"]), 1)
        _, audit = self.post("AuditService/ListEvents", {"requestId": response.getheader("X-Request-Id"), "pageSize": 20}, headers)
        self.assertEqual(audit["items"][0]["method"], "AUDIT_METHOD_SAVE_SMS_SCENE")

        self.post("NotificationService/SaveTemplate", {
            "expectedRevision": template["revision"], "template": {**template, "text": "不要发送验证码", "variables": []},
        }, headers, http_status=400, business_code=40001)
        edit = {**scene, "name": "设备验证"}
        self.post("NotificationService/SaveSmsScene", {"expectedRevision": "0", "scene": edit},
                  headers, http_status=409, business_code=40902)
        _, updated = self.post("NotificationService/SaveSmsScene", {"expectedRevision": "1", "scene": edit}, headers)
        self.assertEqual(updated["id"], scene["id"])
        _, scenes = self.post("NotificationService/ListSmsScenes", {}, headers)
        self.assertEqual(scenes["items"], [updated])

    def test_should_manage_named_storage_locations_with_stable_ids(self):
        self.start_server(WEARBASE_INTEGRATION_FIXTURES="true", RATE_LIMIT="1000")
        self.post("StorageService/GetTopology", {}, http_status=401, business_code=40101)
        _, cookies = self.login("reviewer-code")
        self.post("StorageService/GetTopology", {}, session_headers(cookies),
                  http_status=403, business_code=40302)
        headers, _, _ = self.bind_admin()
        self.post("StorageService/SaveTopology", {
            "expectedRevision": "0", "bucket": {"provider": "OSS", "name": "archive-fixture", "region": "cn-shenzhen"},
        }, {"Cookie": headers["Cookie"], "Origin": ORIGIN}, http_status=401, business_code=40101)
        _, initial = self.post("StorageService/GetTopology", {}, headers)
        self.assertEqual(int(initial["revision"]), 0)

        response, updated = self.post("StorageService/SaveTopology", {
            "expectedRevision": "0", "bucket": {"provider": "OSS", "name": "archive-fixture", "region": "cn-shenzhen"},
        }, headers)
        bucket = updated["buckets"][0]["id"]
        self.assertRegex(bucket, r"^[0-9a-f]{32}$")
        _, audit = self.post("AuditService/ListEvents", {"requestId": response.getheader("x-request-id"), "pageSize": 20}, headers)
        self.assertEqual(audit["items"][0]["method"], "AUDIT_METHOD_SET_STORAGE_CONFIG")

        self.post("StorageService/SaveTopology", {
            "expectedRevision": "1", "location": {"name": "日志", "bucketId": bucket, "prefix": "../logs"},
        }, headers, http_status=400, business_code=40001)
        _, updated = self.post("StorageService/SaveTopology", {
            "expectedRevision": "1", "location": {"name": "设备日志", "bucketId": bucket, "prefix": "devices/logs"},
        }, headers)
        location = updated["locations"][0]["id"]
        self.assertEqual(updated["locations"][0]["prefix"], "devices/logs/")

        self.post("StorageService/SaveTopology", {"expectedRevision": "1", "deleteBucketId": bucket},
                  headers, http_status=409, business_code=40902)
        self.post("StorageService/SaveTopology", {"expectedRevision": "2", "deleteBucketId": bucket},
                  headers, http_status=400, business_code=40001)
        _, updated = self.post("StorageService/SaveTopology", {
            "expectedRevision": "2", "location": {"id": location, "name": "设备归档", "bucketId": bucket},
        }, headers)
        self.assertEqual(updated["locations"][0]["id"], location)
        self.assertEqual(updated["locations"][0]["name"], "设备归档")

        pb_response, raw = pb_api.PbApiTest.request(
            self, "POST", "/pb/admin/v1/StorageService/GetTopology", b"",
            {**headers, "Content-Type": "application/x-protobuf"},
        )
        self.assertEqual(pb_response.status, 200)
        self.assertEqual(pb_api.first_str(pb_api.parse(pb_api.str_fields(pb_api.parse(raw), 3)[0]), 1), location)

        self.post("StorageService/SaveTopology", {"expectedRevision": "3", "deleteLocationId": location}, headers)
        _, final = self.post("StorageService/SaveTopology", {"expectedRevision": "4", "deleteBucketId": bucket}, headers)
        self.assertFalse(final.get("locations"))
        self.assertFalse(final.get("buckets"))
        _, legacy = self.post("StorageService/GetProviderConfig", {"provider": "OSS"}, headers)
        self.assertEqual(int(legacy["revision"]), 0)

    def test_should_save_and_use_console_storage_without_restarting(self):
        self.start_server(WEARBASE_INTEGRATION_FIXTURES="true", RATE_LIMIT="1000")
        headers, secret, instant = self.bind_admin()
        _, initial = self.post("StorageService/GetProviderConfig", {"provider": "OSS"}, headers)
        self.assertTrue(initial.get("managedStorageAllowed"))
        self.assertNotIn("managedStorage", initial)
        draft = {
            "provider": "OSS", "credentialRef": "console-managed", "expectedRevision": "0",
            "storageConnection": {
                "region": "cn-shenzhen", "bucket": "console-oss-test", "objectPrefix": "tests/",
                "credentials": {
                    "accessKeyId": "example_access_key",
                    "secretAccessKey": "nonsecret_fixture_value",
                    "sessionToken": "fixture-session-token",
                },
            },
        }
        _, error = self.post("StorageService/SetProviderConfig", draft, headers,
                             http_status=403, business_code=40303)
        self.assertIsNone(error)
        grant = self.verify_write(draft, headers, secret, instant)
        changed = {**draft, "storageConnection": {**draft["storageConnection"],
                   "bucket": "changed-target-test"}, "stepUpToken": grant}
        self.post("StorageService/SetProviderConfig", changed, headers,
                  http_status=403, business_code=40303)
        _, saved = self.post("StorageService/SetProviderConfig", {**draft, "stepUpToken": grant}, headers)
        self.assertEqual(saved["credentialRef"], "console-managed")
        self.assertEqual(saved["managedStorage"], {
            "region": "cn-shenzhen", "bucket": "console-oss-test", "objectPrefix": "tests/",
        })
        self.assertNotIn("credentials", saved["managedStorage"])
        self.assertNotIn("nonsecret_fixture_value", json.dumps(saved))

        payload = {"provider": "OSS", "objectKey": "console-live"}
        _, written = self.post("StorageService/PutTestObject", {**payload, "content": "Y29uc29sZQ=="}, headers)
        _, read = self.post("StorageService/GetTestObject", payload, headers)
        self.assertEqual((written["result"]["status"], read["result"]["status"]), ("SUCCEEDED", "SUCCEEDED"))
        self.assertEqual(read["content"], "Y29uc29sZQ==")

    def test_should_require_totp_to_save_console_smtp_without_returning_credentials(self):
        self.start_server(WEARBASE_INTEGRATION_FIXTURES="true", RATE_LIMIT="1000")
        headers, secret, instant = self.bind_admin()
        _, initial = self.post("NotificationService/GetChannelConfig", {"provider": "SMTP"}, headers)
        self.assertTrue(initial.get("managedSmtpAllowed"))
        draft = {
            "provider": "SMTP", "credentialRef": "console-managed", "expectedRevision": "0",
            "smtpConnection": {
                "settings": {"host": "smtp.example.test", "port": 465,
                             "sender": "mailer@example.test", "allowedTestEmails": ["success@smtp.example.test"]},
                "credentials": {"username": "smtp-fixture-user", "password": "smtp-fixture-password"},
            },
        }
        save = "NotificationService/SetChannelConfig"
        self.post(save, {**draft, "smtpConnection": {"settings": draft["smtpConnection"]["settings"]}},
                  headers, http_status=400, business_code=40001)
        self.post(save, draft, headers, http_status=403, business_code=40303)
        grant = self.verify_write(draft, headers, secret, instant)
        altered = {**draft["smtpConnection"], "credentials": {"username": "different", "password": "different"}}
        self.post(save, {**draft, "smtpConnection": altered, "stepUpToken": grant},
                  headers, http_status=403, business_code=40303)
        _, saved = self.post(save, {**draft, "stepUpToken": grant}, headers)
        self.assertEqual(saved["managedSmtp"], draft["smtpConnection"]["settings"])
        self.assertNotIn("smtp-fixture-user", json.dumps(saved))
        self.assertNotIn("smtp-fixture-password", json.dumps(saved))

    def test_should_distinguish_smtp_acceptance_from_mail_delivery(self):
        self.start_server(WEARBASE_INTEGRATION_FIXTURES="true", RATE_LIMIT="1000")
        headers, secret, instant = self.bind_admin()
        provider = "SMTP"
        _, cfg = self.post("NotificationService/GetChannelConfig", {"provider": provider}, headers)
        self.assertIn("fixture", cfg["credentialRefs"])
        config = {"provider": provider, "credentialRef": "fixture", "expectedRevision": "0"}
        self.post("NotificationService/SetChannelConfig", config, headers,
                  http_status=403, business_code=40303)
        grant = self.verify_write(config, headers, secret, instant)
        self.post("NotificationService/SetChannelConfig", {**config, "stepUpToken": grant}, headers)
        self.save_template(provider, "smtp-preview", headers,
                           subject="Hello {{name}}", text="Hello {{name}}", html="<p>Hello {{name}}</p>",
                           variables=["name"])
        request = {"provider": provider, "templateId": "smtp-preview", "variables": {"name": "WearBase"}}
        self.post("NotificationService/SendTest", {**request, "target": "outside@example.invalid"}, headers,
                  http_status=400, business_code=40001)
        for target, expected in (("success@smtp.example.test", "ACCEPTED"),
                                 ("reject@smtp.example.test", "FAILED")):
            with self.subTest(target=target):
                _, submitted = self.post("NotificationService/SendTest", {**request, "target": target}, headers)
                self.assertEqual(submitted["status"], expected)
                _, result = self.post("NotificationService/GetResult", {"recordId": submitted["recordId"]}, headers)
                self.assertEqual(result["status"], expected)
                self.assertNotIn(target, json.dumps(result))
        uncertain = {**request, "target": "ambiguous@smtp.example.test", "idempotencyKey": "b" * 32}
        _, error = self.post("NotificationService/SendTest", uncertain,
                             headers, http_status=503, business_code=50301)
        _, retry = self.post("NotificationService/SendTest", uncertain, headers)
        self.assertEqual(retry["recordId"], error["integrationRecordId"])
        self.assertEqual(retry["status"], "PENDING")
        _, ambiguous = self.post("NotificationService/GetResult", {"recordId": error["integrationRecordId"]}, headers)
        self.assertEqual(ambiguous["status"], "PENDING")

    def test_should_limit_domestic_sms_to_designated_test_numbers(self):
        self.start_server(WEARBASE_INTEGRATION_FIXTURES="true", RATE_LIMIT="1000")
        headers, secret, instant = self.bind_admin()
        for provider, cloud_template in (("ALIYUN_SMS", "SMS_123456"), ("TENCENT_SMS", "123456")):
            with self.subTest(provider=provider):
                _, cfg = self.post("NotificationService/GetChannelConfig", {"provider": provider}, headers)
                self.assertIn("fixture", cfg["credentialRefs"])
                draft = {"provider": provider, "credentialRef": "fixture", "expectedRevision": "0"}
                grant = self.verify_write(draft, headers, secret, instant)
                self.post("NotificationService/SetChannelConfig", {**draft, "stepUpToken": grant}, headers)
                instant += 30
                _, template = self.post("NotificationService/SaveTemplate", {
                    "expectedRevision": "0",
                    "template": {"provider": provider, "templateId": "verify", "providerTemplateId": cloud_template,
                                 "text": "验证码 {{code}}", "variables": ["code"]},
                }, headers)
                self.assertEqual(template["providerTemplateId"], cloud_template)
                send = {"provider": provider, "templateId": "verify", "variables": {"code": "123456"}}
                self.post("NotificationService/SendTest", {**send, "target": "+8613700000000"}, headers,
                          http_status=400, business_code=40001)
                route = "NotificationService/SendTest"
                key = ("a" if provider == "ALIYUN_SMS" else "b") * 32
                body = {**send, "target": "+8613800000000", "idempotencyKey": key}
                _, submitted = self.post(route, body, headers)
                self.assertEqual(submitted["status"], "PENDING")
                _, replayed = self.post(route, body, headers)
                self.assertEqual(replayed["recordId"], submitted["recordId"])
                _, legacy = self.post(route, {**send, "target": "13800000000"}, headers)
                self.assertEqual(legacy["recordId"], submitted["recordId"])
                wire = pb_api.message([
                    pb_api.tag_varint(1, 5 if provider == "ALIYUN_SMS" else 6),
                    pb_api.tag_bytes(2, b"verify"), pb_api.tag_bytes(3, b"13800000000"),
                    pb_api.tag_bytes(4, pb_api.tag_bytes(1, b"code") + pb_api.tag_bytes(2, b"123456")),
                    pb_api.tag_bytes(5, key.encode()),
                ])
                response, raw = pb_api.PbApiTest.request(
                    self, "POST", "/pb/admin/v1/" + route, wire,
                    {**headers, "Content-Type": "application/x-protobuf"})
                self.assertEqual(response.status, 200)
                self.assertEqual(pb_api.str_fields(pb_api.parse(raw), 1)[0].decode(), submitted["recordId"])
                for change, reason in (({"variables": {"code": "654321"}}, "reused"),
                                       ({"idempotencyKey": "bad"}, "invalid")):
                    _, rejected = self.post(route, {**body, **change}, headers, 400, 40001)
                    self.assertEqual(rejected["fields"], [{"field": "idempotencyKey", "reason": reason}])
                self.post(route, body, {**headers, "X-CSRF-Token": "invalid"}, 401, 40101)
                _, final = self.post("NotificationService/GetResult", {"recordId": submitted["recordId"]}, headers)
                self.assertEqual(final["status"], "SUCCEEDED")
                _, again = self.post(route, body, headers)
                self.assertEqual(again, final)
                self.assertNotIn("13800000000", json.dumps(final))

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

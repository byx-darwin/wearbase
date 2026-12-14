//! Exercises the Laravel route groups through the same application builder used by the server.

use laravel::{
    config::Env,
    crypt::{Cipher, Encrypter},
    testing::MakesHttpRequests,
};
use prost::Message;
use serde_json::json;
use wearbase_server::{app, proto::admin::v1, service::AppState};

const ORIGIN: &str = "http://localhost";

#[tokio::test]
async fn test_should_mount_operations_and_both_admin_transports() -> anyhow::Result<()> {
    let directory = tempfile::tempdir()?;
    let base_path = directory.path().to_string_lossy();
    let key = Encrypter::generate_key(Cipher::Aes256Cbc);
    let env = Env::from_iter([
        ("APP_BASE_PATH", base_path.as_ref()),
        ("APP_ENV", "testing"),
        ("APP_KEY", key.as_str()),
        ("APP_URL", ORIGIN),
        ("APP_VERSION", "route-test-version"),
        ("ENTERPRISE_PROVIDER", "mock"),
        ("OTEL_SDK_DISABLED", "true"),
        ("QUEUE_CONNECTION", "sync"),
        ("SESSION_DRIVER", "memory"),
    ]);
    let application = app::configure(env)?.try_create()?;

    application
        .get("/health")
        .await
        .assert_ok()
        .assert_see("ok");
    application
        .get("/api/version")
        .await
        .assert_ok()
        .assert_see("route-test-version");
    application
        .get("/api/admin/v1/session")
        .await
        .assert_unauthorized();
    application
        .post("/pb/admin/v1/AuthService/GetSession")
        .await
        .assert_unauthorized()
        .assert_header("content-type", "application/x-protobuf");
    assert_eq!(
        application
            .resolve::<AppState>()
            .await
            .config
            .public_origin
            .as_deref(),
        Some(ORIGIN),
    );
    application
        .post("/api/admin/v1/AuthService/StartLogin")
        .header("origin", ORIGIN)
        .json(json!({ "purpose": "LOGIN" }))
        .await
        .assert_ok()
        .assert_json_path("code", 200);

    Ok(())
}

#[tokio::test]
async fn integration_routes_require_authentication_in_both_transports() -> anyhow::Result<()> {
    let directory = tempfile::tempdir()?;
    let application = app::configure(feishu_env(&directory, "fixture-tenant"))?.try_create()?;
    for method in [
        "AuditService/ListIncidents",
        "AuditService/GetIncident",
        "AuditService/ReviewIncident",
        "StorageService/GetProviderConfig",
        "StorageService/PutTestObject",
        "StorageService/GetResult",
        "NotificationService/GetChannelConfig",
        "NotificationService/SendTest",
        "NotificationService/GetResult",
    ] {
        application
            .post(format!("/api/admin/v1/{method}"))
            .json(json!({}))
            .await
            .assert_unauthorized()
            .assert_json_path("code", 40101);
        application
            .post(format!("/pb/admin/v1/{method}"))
            .header("content-type", "application/x-protobuf")
            .body(Vec::new())
            .await
            .assert_unauthorized()
            .assert_header("content-type", "application/x-protobuf");
    }
    Ok(())
}

#[tokio::test]
async fn test_should_render_framework_body_rejections_using_admin_protocols() -> anyhow::Result<()>
{
    let directory = tempfile::tempdir()?;
    let application = app::configure(feishu_env(&directory, "fixture-tenant"))?.try_create()?;
    let content = vec![b' '; 2 * 1024 * 1024 + 1];
    application
        .post("/api/admin/v1/AuthService/StartLogin")
        .header("content-type", "application/json")
        .body(content.clone())
        .await
        .assert_status(413)
        .assert_json_path("code", 40001)
        .assert_json_path("data.fields.0.reason", "too_large");
    application
        .post("/pb/admin/v1/AuthService/StartLogin")
        .header("content-type", "application/x-protobuf")
        .body(content)
        .await
        .assert_status(413)
        .assert_header("content-type", "application/x-protobuf");
    Ok(())
}

fn dingtalk_env(directory: &tempfile::TempDir, secret: &str) -> anyhow::Result<Env> {
    let key = Encrypter::generate_key(Cipher::Aes256Cbc);
    Ok(Env::from_iter([
        (
            "APP_BASE_PATH",
            directory
                .path()
                .to_str()
                .ok_or_else(|| anyhow::anyhow!("invalid path"))?,
        ),
        ("APP_ENV", "testing"),
        ("APP_KEY", key.as_str()),
        ("APP_URL", "https://admin.example.test"),
        ("ENTERPRISE_PROVIDER", "dingtalk"),
        ("DINGTALK_CORP_ID", "ding-test-corp"),
        ("DINGTALK_CLIENT_ID", "ding-test-client"),
        ("DINGTALK_CLIENT_SECRET", secret),
        ("OTEL_SDK_DISABLED", "true"),
        ("QUEUE_CONNECTION", "sync"),
        ("SESSION_DRIVER", "memory"),
    ]))
}

#[tokio::test]
async fn test_should_start_only_configured_dingtalk_authorization() -> anyhow::Result<()> {
    let directory = tempfile::tempdir()?;
    let application =
        app::configure(dingtalk_env(&directory, "fixture-credential")?)?.try_create()?;
    let origin = "https://admin.example.test";
    let response = application
        .post("/api/admin/v1/AuthService/StartLogin")
        .header("origin", origin)
        .json(json!({ "purpose": "LOGIN" }))
        .await;
    response
        .assert_ok()
        .assert_json_path("data.provider", "DINGTALK")
        .assert_see("login.dingtalk.com/oauth2/auth");
    let payload = response.json();
    let authorize_url = payload
        .pointer("/data/authorizeUrl")
        .and_then(serde_json::Value::as_str)
        .ok_or_else(|| anyhow::anyhow!("missing authorization URL"))?;
    assert!(authorize_url.contains("scope=openid%20corpid"));
    let authorize = reqwest::Url::parse(authorize_url)?;
    let pairs: std::collections::HashMap<_, _> = authorize.query_pairs().collect();
    assert_eq!(
        pairs.get("corpId").map(AsRef::as_ref),
        Some("ding-test-corp")
    );
    assert_eq!(
        pairs.get("redirect_uri").map(AsRef::as_ref),
        Some("https://admin.example.test/login/callback")
    );
    assert_eq!(
        pairs.get("state").map(AsRef::as_ref),
        payload
            .pointer("/data/state")
            .and_then(serde_json::Value::as_str)
    );
    assert!(!authorize_url.contains("fixture-credential"));
    Ok(())
}

#[tokio::test]
async fn test_should_fail_closed_on_incomplete_dingtalk_configuration() -> anyhow::Result<()> {
    let directory = tempfile::tempdir()?;
    let application = app::configure(dingtalk_env(&directory, "")?)?.try_create()?;
    let origin = "https://admin.example.test";
    application
        .post("/api/admin/v1/AuthService/StartLogin")
        .header("origin", origin)
        .json(json!({ "purpose": "LOGIN" }))
        .await
        .assert_status(503)
        .assert_json_path("code", 50301);
    let response = application
        .post("/pb/admin/v1/AuthService/StartLogin")
        .header("origin", origin)
        .header("content-type", "application/x-protobuf")
        .body(
            v1::StartLoginRequest {
                purpose: v1::LoginPurpose::Login as i32,
            }
            .encode_to_vec(),
        )
        .await;
    response
        .assert_status(503)
        .assert_header("content-type", "application/x-protobuf")
        .assert_cookie_missing("wb_login_nonce");
    Ok(())
}

fn feishu_env(directory: &tempfile::TempDir, tenant: &str) -> Env {
    let base_path = directory.path().to_string_lossy();
    let key = Encrypter::generate_key(Cipher::Aes256Cbc);
    let origin = "https://admin.example.test";
    Env::from_iter([
        ("APP_BASE_PATH", base_path.as_ref()),
        ("APP_ENV", "testing"),
        ("APP_KEY", key.as_str()),
        ("PUBLIC_ORIGIN", origin),
        ("ENTERPRISE_PROVIDER", "feishu"),
        ("FEISHU_TENANT_KEY", tenant),
        ("FEISHU_APP_ID", "cli_fixture"),
        ("FEISHU_APP_SECRET", "feishu-fixture-credential"),
        ("QUEUE_CONNECTION", "sync"),
        ("SESSION_DRIVER", "memory"),
    ])
}

#[tokio::test]
async fn test_should_start_feishu_authorization_for_the_configured_tenant() -> anyhow::Result<()> {
    let directory = tempfile::tempdir()?;
    let origin = "https://admin.example.test";
    let env = feishu_env(&directory, "feishu-test-tenant");
    let application = app::configure(env)?.try_create()?;
    let response = application
        .post("/api/admin/v1/AuthService/StartLogin")
        .header("origin", origin)
        .json(json!({ "purpose": "LOGIN" }))
        .await;
    response
        .assert_ok()
        .assert_cookie_present("wb_login_nonce")
        .assert_json_path("data.provider", "FEISHU");
    let result = response.json();
    let raw_url = result
        .pointer("/data/authorizeUrl")
        .and_then(serde_json::Value::as_str)
        .ok_or_else(|| anyhow::anyhow!("missing authorization URL"))?;
    assert!(!raw_url.contains("feishu-fixture-credential"));
    let url = reqwest::Url::parse(raw_url)?;
    assert_eq!(url.host_str(), Some("accounts.feishu.cn"));
    assert_eq!(url.path(), "/open-apis/authen/v1/authorize");
    let query: std::collections::HashMap<_, _> = url.query_pairs().collect();
    for (key, value) in [
        ("client_id", "cli_fixture"),
        ("redirect_uri", "https://admin.example.test/login/callback"),
        ("scope", "contact:user.employee_id:readonly"),
        ("code_challenge_method", "S256"),
        ("target_tenant", "feishu-test-tenant"),
    ] {
        assert_eq!(query.get(key).map(AsRef::as_ref), Some(value));
    }
    let challenge = query
        .get("code_challenge")
        .ok_or_else(|| anyhow::anyhow!("missing PKCE challenge"))?;
    assert_eq!(challenge.len(), 43);
    assert!(
        challenge
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
    );
    assert_eq!(
        query.get("state").map(AsRef::as_ref),
        result
            .pointer("/data/state")
            .and_then(serde_json::Value::as_str)
    );
    Ok(())
}

#[tokio::test]
async fn test_should_fail_closed_when_feishu_has_no_tenant() -> anyhow::Result<()> {
    let directory = tempfile::tempdir()?;
    let application = app::configure(feishu_env(&directory, ""))?.try_create()?;
    application
        .post("/api/admin/v1/AuthService/StartLogin")
        .header("origin", "https://admin.example.test")
        .json(json!({ "purpose": "LOGIN" }))
        .await
        .assert_status(503)
        .assert_json_path("code", 50301)
        .assert_cookie_missing("wb_login_nonce");
    Ok(())
}

#[tokio::test]
async fn test_should_require_a_session_for_authenticator_replacement() -> anyhow::Result<()> {
    let directory = tempfile::tempdir()?;
    let application = app::configure(feishu_env(&directory, "fixture-tenant"))?.try_create()?;
    for rpc in [
        "StartTotpReplacement",
        "VerifyTotpReplacementIdentity",
        "BeginTotpReplacement",
        "ConfirmTotpReplacement",
    ] {
        application
            .post(format!("/api/admin/v1/AuthService/{rpc}"))
            .json(json!({}))
            .await
            .assert_unauthorized()
            .assert_json_path("code", 40101);
        application
            .post(format!("/pb/admin/v1/AuthService/{rpc}"))
            .header("content-type", "application/x-protobuf")
            .body(Vec::new())
            .await
            .assert_unauthorized()
            .assert_header("content-type", "application/x-protobuf");
    }
    Ok(())
}

#[tokio::test]
async fn test_should_require_a_session_for_personal_email_on_both_transports() -> anyhow::Result<()>
{
    let directory = tempfile::tempdir()?;
    let application = app::configure(feishu_env(&directory, "fixture-tenant"))?.try_create()?;
    for rpc in ["GetEmail", "SendEmailCode", "ConfirmEmail"] {
        application
            .post(format!("/api/admin/v1/ProfileService/{rpc}"))
            .json(json!({}))
            .await
            .assert_unauthorized()
            .assert_json_path("code", 40101);
        application
            .post(format!("/pb/admin/v1/ProfileService/{rpc}"))
            .header("content-type", "application/x-protobuf")
            .body(Vec::new())
            .await
            .assert_unauthorized()
            .assert_header("content-type", "application/x-protobuf");
    }
    Ok(())
}

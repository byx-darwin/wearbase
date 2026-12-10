//! Exercises the Laravel route groups through the same application builder used by the server.

use laravel::{
    config::Env,
    crypt::{Cipher, Encrypter},
    testing::MakesHttpRequests,
};
use serde_json::json;
use wearbase_server::{app, service::AppState};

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

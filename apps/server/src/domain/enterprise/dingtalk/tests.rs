#![allow(
    clippy::indexing_slicing,
    reason = "JSON value indexing in fixtures and assertions reports missing keys as null"
)]

use std::{collections::HashSet, sync::Arc};

use axum::{
    Json, Router,
    extract::{Path, Query, State},
    http::HeaderMap,
    response::{IntoResponse, Response as FixtureResponse},
    routing::{get, post},
};
use serde_json::Value;
use tokio::{net::TcpListener, task::JoinHandle};

use super::{
    super::acceptance::{self, ORIGIN},
    *,
};

#[derive(Clone, Default)]
struct UsedCodes(Arc<Mutex<HashSet<String>>>);

async fn user_token(State(redeemed): State<UsedCodes>, Json(body): Json<Value>) -> FixtureResponse {
    assert_eq!(body["clientId"], "fixture-client");
    assert_eq!(body["clientSecret"], "fixture-secret-for-tests");
    assert_eq!(body["grantType"], "authorization_code");
    let code = body["code"].as_str().unwrap_or_default();
    let (user, _) = code.split_once('_').unwrap_or_default();
    if user == "malformed" {
        return "invalid response".into_response();
    }
    if user == "oversized" {
        return "x".repeat(16 * 1024 + 1).into_response();
    }
    let mut redeemed = redeemed.0.lock().await;
    if !matches!(
        user,
        "first-admin" | "employee" | "external" | "other-tenant" | "no-tenant"
    ) || !redeemed.insert(code.to_owned())
    {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({"code": "invalidAuthCode"})),
        )
            .into_response();
    }
    let mut response = json!({"accessToken": format!("user-token-{user}"), "expireIn": 7200});
    if user != "no-tenant" {
        response["corpId"] = json!(if user == "other-tenant" {
            "other-corp"
        } else {
            "ding-tenant"
        });
    }
    Json(response).into_response()
}

async fn profile(headers: HeaderMap) -> Json<Value> {
    let user = headers
        .get("x-acs-dingtalk-access-token")
        .and_then(|value| value.to_str().ok())
        .and_then(|token| token.strip_prefix("user-token-"));
    assert!(matches!(
        user,
        Some("first-admin" | "employee" | "external")
    ));
    Json(json!({"unionId": user, "nick": "企业员工", "openId": "opaque"}))
}

async fn app_token(
    Path(corp_id): Path<String>,
    Json(body): Json<Value>,
) -> (StatusCode, Json<Value>) {
    assert_eq!(
        body,
        json!({
            "client_id":"fixture-client", "client_secret":"fixture-secret-for-tests",
            "grant_type":"client_credentials"
        })
    );
    if corp_id == "ding-tenant" {
        (
            StatusCode::OK,
            Json(json!({"access_token":"directory-token", "expires_in":7200})),
        )
    } else {
        (
            StatusCode::BAD_REQUEST,
            Json(json!({"code":"unauthorized.client"})),
        )
    }
}

#[derive(Deserialize)]
struct DirectoryQuery {
    access_token: String,
}

async fn directory(Query(query): Query<DirectoryQuery>, Json(body): Json<Value>) -> Json<Value> {
    assert_eq!(query.access_token, "directory-token");
    match body["unionid"].as_str() {
        Some("external") => Json(json!({"errcode":"0", "result":{
            "contact_type":"1", "userid":"first-admin"
        }})),
        Some(user @ ("first-admin" | "employee")) => Json(json!({
            "errcode":0,"result":{"contact_type":0,"userid":user}
        })),
        _ => Json(json!({"errcode":60121})),
    }
}

async fn fixture() -> anyhow::Result<(DingtalkIdentityVerifier, JoinHandle<()>)> {
    let listener = TcpListener::bind(("127.0.0.1", 0)).await?;
    let url = Url::parse(&format!("http://{}/", listener.local_addr()?))?;
    let routes = Router::new()
        .route("/v1.0/oauth2/userAccessToken", post(user_token))
        .route("/v1.0/oauth2/{corp_id}/token", post(app_token))
        .route("/v1.0/contact/users/me", get(profile))
        .route("/topapi/user/getbyunionid", post(directory))
        .with_state(UsedCodes::default());
    let server = tokio::spawn(async move {
        assert!(axum::serve(listener, routes).await.is_ok());
    });
    let mut verifier = DingtalkIdentityVerifier::new(
        "ding-tenant".to_owned(),
        "fixture-client".to_owned(),
        SecretString::from("fixture-secret-for-tests"),
        &format!("{ORIGIN}/login/callback"),
    )
    .ok_or_else(|| anyhow::anyhow!("invalid test verifier configuration"))?;
    verifier.api_url = url.clone();
    verifier.directory_url = url;
    Ok((verifier, server))
}

#[tokio::test]
async fn test_should_resolve_only_internal_members_of_the_configured_dingtalk_tenant()
-> anyhow::Result<()> {
    let (verifier, server) = fixture().await?;
    let now = OffsetDateTime::UNIX_EPOCH;
    for code in ["other-tenant_1", "no-tenant_2", "external_3", "wecom_4"] {
        assert!(
            verifier.verify(code, "nonce", now).await?.is_none(),
            "unexpected identity for fixture {code}"
        );
    }
    let identity = verifier.verify("first-admin_5", "nonce", now).await?;
    assert_eq!(
        identity.map(|value| value.subject).as_deref(),
        Some("dingtalk:ding-tenant:first-admin")
    );
    assert!(
        verifier
            .verify("first-admin_5", "nonce", now)
            .await?
            .is_none()
    );
    assert!(
        verifier
            .authorize_url(EnterpriseProvider::Wecom, "state", "nonce")
            .is_none()
    );
    assert!(
        verifier
            .authorize_url(EnterpriseProvider::Feishu, "state", "nonce")
            .is_none()
    );
    server.abort();
    Ok(())
}

#[tokio::test]
async fn test_should_fail_closed_when_dingtalk_returns_malformed_or_oversized_data()
-> anyhow::Result<()> {
    let (verifier, server) = fixture().await?;
    for code in ["malformed_1", "oversized_2"] {
        assert!(matches!(
            verifier.verify(code, "nonce", OffsetDateTime::UNIX_EPOCH).await,
            Err(error) if error.code() == BusinessCode::ServiceUnavailable
        ));
    }
    verifier
        .verify("first-admin_3", "nonce", OffsetDateTime::UNIX_EPOCH)
        .await?;
    let diagnostic = format!("{verifier:?}");
    assert!(!diagnostic.contains("fixture-secret-for-tests"));
    assert!(!diagnostic.contains("directory-token"));
    server.abort();
    Ok(())
}

#[tokio::test]
#[ignore = "requires an isolated PostgreSQL harness database bootstrapped for DingTalk and Redis"]
async fn test_should_run_dingtalk_admission_from_bootstrap_to_logout_over_http_and_pb()
-> anyhow::Result<()> {
    let provider = EnterpriseProvider::Dingtalk;
    let storage = acceptance::Storage::load(provider)?;
    let (verifier, fixture_server) = fixture().await?;
    let result = acceptance::run_admission(
        &storage,
        provider,
        verifier,
        "dingtalk:ding-tenant:first-admin",
        &["other-tenant_login", "external_login", "wecom_login"],
    )
    .await;
    fixture_server.abort();
    result
}

use std::{
    collections::HashSet,
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
};

use axum::{
    Json, Router,
    extract::State,
    http::{HeaderMap, Uri},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use serde_json::{Value, json};
use tokio::{net::TcpListener, sync::Mutex, task::JoinHandle};

use super::{
    super::acceptance::{self, ORIGIN},
    *,
};

const TENANT: &str = "feishu-tenant";
const APP_ID: &str = "cli_fixture";
const FIXTURE_SECRET: &str = "feishu-fixture-credential";
const NONCE: &str = "abababababababababababababababababababababababababababababababab";
const OTHER_NONCE: &str = "cdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcd";
const EXPECTED_CHALLENGE: &str = "Ub9IJxq3Mn9bu2xhSyBpK5CqgrD67ZxvTTQEYY4vfOk";

#[derive(Deserialize)]
struct TokenRequest {
    grant_type: String,
    client_id: String,
    client_secret: String,
    redirect_uri: String,
    code: String,
    code_verifier: String,
}

#[derive(Default)]
struct Fixture {
    codes: Mutex<HashSet<String>>,
    retrying_profile_requests: AtomicUsize,
}

async fn token(
    State(fixture): State<Arc<Fixture>>,
    Json(request): Json<TokenRequest>,
) -> (StatusCode, Json<Value>) {
    assert_eq!(request.grant_type, "authorization_code");
    assert_eq!(request.client_id, APP_ID);
    assert_eq!(request.client_secret, FIXTURE_SECRET);
    assert_eq!(request.redirect_uri, format!("{ORIGIN}/login/callback"));
    assert_eq!(request.code_verifier.len(), 43);
    assert_ne!(request.code_verifier, NONCE);
    if request.code == "first-admin_bound" {
        let Some(hash) = sha256() else {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(json!({"code": 20050})),
            );
        };
        let challenge =
            BASE64URL_NOPAD.encode(hash.hash(request.code_verifier.as_bytes()).as_ref());
        if challenge != EXPECTED_CHALLENGE {
            return (StatusCode::BAD_REQUEST, Json(json!({"code": 20049})));
        }
    }
    let (actor, _) = request.code.split_once('_').unwrap_or_default();
    if matches!(actor, "wecom" | "dingtalk") {
        return (StatusCode::BAD_REQUEST, Json(json!({"code": 20024})));
    }
    if actor == "bad-redirect" {
        return (StatusCode::BAD_REQUEST, Json(json!({"code": 20071})));
    }
    if !fixture.codes.lock().await.insert(request.code.clone()) {
        return (StatusCode::BAD_REQUEST, Json(json!({"code": 20065})));
    }
    match actor {
        "token-unavailable" => (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(json!({"code": 20050})),
        ),
        "long-token" => (
            StatusCode::OK,
            Json(json!({"code":0,"access_token":"a".repeat(4096),"token_type":"Bearer"})),
        ),
        "retry-profile" | "large-profile" | "accepted-profile" | "plain-profile"
        | "first-admin" | "employee" | "wrong-tenant" | "no-tenant" | "no-user-id" | "resigned"
        | "custom-id" => (
            StatusCode::OK,
            Json(
                json!({"code":0,"access_token":format!("fixture-token-{actor}"),"token_type":"Bearer"}),
            ),
        ),
        _ => (StatusCode::BAD_REQUEST, Json(json!({"code": 20003}))),
    }
}

async fn profile(State(fixture): State<Arc<Fixture>>, uri: Uri, headers: HeaderMap) -> Response {
    let token = headers
        .get("authorization")
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.strip_prefix("Bearer "));
    let actor = token.and_then(|value| value.strip_prefix("fixture-token-"));
    let current = |user_id: &str| json!({"code":0,"data":{"tenant_key":TENANT,"user_id":user_id,"name":"飞书成员"}});
    assert!(uri.query().is_none());
    if actor == Some("retry-profile")
        && fixture
            .retrying_profile_requests
            .fetch_add(1, Ordering::Relaxed)
            == 0
    {
        return (StatusCode::SERVICE_UNAVAILABLE, Json(json!({"code": 0}))).into_response();
    }
    let status = if actor == Some("accepted-profile") {
        StatusCode::ACCEPTED
    } else {
        StatusCode::OK
    };
    if actor == Some("plain-profile") {
        return current("first-admin").to_string().into_response();
    }
    if token.is_some_and(|value| value.len() == 4096 && value.bytes().all(|byte| byte == b'a')) {
        return Json(current("first-admin")).into_response();
    }
    (status, Json(match actor {
        Some("first-admin" | "retry-profile" | "accepted-profile") => current("first-admin"),
        Some("large-profile") => {
            json!({"code":0,"data":{"tenant_key":TENANT,"user_id":"first-admin","name":"x".repeat(16 * 1024)}})
        }
        Some("employee") => current("employee"),
        Some("custom-id") => current("alice+ops"),
        Some("wrong-tenant") => {
            json!({"code":0,"data":{"tenant_key":"other-company","user_id":"first-admin"}})
        }
        Some("no-tenant") => json!({"code":0,"data":{"user_id":"first-admin"}}),
        Some("no-user-id") => {
            json!({"code":0,"data":{"tenant_key":TENANT,"open_id":"first-admin"}})
        }
        Some("resigned") => json!({"code":20021}),
        _ => json!({"code":20005}),
    })).into_response()
}

async fn fixture() -> anyhow::Result<(FeishuIdentityVerifier, JoinHandle<()>)> {
    let listener = TcpListener::bind(("127.0.0.1", 0)).await?;
    let address = listener.local_addr()?;
    let url = Url::parse(&format!("http://{address}/"))?;
    let app = Router::new()
        .route("/open-apis/authen/v2/oauth/token", post(token))
        .route("/open-apis/authen/v1/user_info", get(profile))
        .with_state(Arc::new(Fixture::default()));
    let server = tokio::spawn(async move {
        assert!(axum::serve(listener, app).await.is_ok());
    });
    let mut verifier = FeishuIdentityVerifier::new(
        TENANT.to_owned(),
        APP_ID.to_owned(),
        SecretString::from(FIXTURE_SECRET),
        &format!("{ORIGIN}/login/callback"),
    )
    .ok_or_else(|| anyhow::anyhow!("invalid fixture configuration"))?;
    verifier.api_url = url;
    verifier.profile_client =
        OutboundClient::new([Upstream::fixture(UPSTREAM, address, profile_settings())?])?;
    Ok((verifier, server))
}

#[tokio::test]
async fn test_should_retry_a_temporary_failure_in_the_feishu_profile_lookup() -> anyhow::Result<()>
{
    let (verifier, server) = fixture().await?;
    let identity = verifier
        .verify("retry-profile_1", NONCE, OffsetDateTime::UNIX_EPOCH)
        .await?;
    assert_eq!(
        identity.map(|user| user.subject).as_deref(),
        Some("feishu:feishu-tenant:first-admin")
    );
    server.abort();
    Ok(())
}

#[tokio::test]
async fn test_should_return_service_unavailable_for_a_non_200_feishu_profile() -> anyhow::Result<()>
{
    let (verifier, server) = fixture().await?;
    let result = verifier
        .verify("accepted-profile_1", NONCE, OffsetDateTime::UNIX_EPOCH)
        .await;
    assert!(matches!(result, Err(error) if error.code() == BusinessCode::ServiceUnavailable));
    server.abort();
    Ok(())
}

#[tokio::test]
async fn test_should_decode_feishu_json_independent_of_its_response_content_type()
-> anyhow::Result<()> {
    let (verifier, server) = fixture().await?;
    let identity = verifier
        .verify("plain-profile_1", NONCE, OffsetDateTime::UNIX_EPOCH)
        .await?;
    assert_eq!(
        identity.map(|user| user.subject).as_deref(),
        Some("feishu:feishu-tenant:first-admin")
    );
    server.abort();
    Ok(())
}

#[tokio::test]
async fn test_should_forward_a_feishu_access_token_at_its_existing_length_limit()
-> anyhow::Result<()> {
    let (verifier, server) = fixture().await?;
    let identity = verifier
        .verify("long-token_1", NONCE, OffsetDateTime::UNIX_EPOCH)
        .await?;
    assert_eq!(
        identity.map(|user| user.subject).as_deref(),
        Some("feishu:feishu-tenant:first-admin")
    );
    server.abort();
    Ok(())
}

#[tokio::test]
async fn test_should_reject_feishu_profiles_over_16_kib() -> anyhow::Result<()> {
    let (verifier, server) = fixture().await?;
    let result = verifier
        .verify("large-profile_1", NONCE, OffsetDateTime::UNIX_EPOCH)
        .await;
    assert!(matches!(result, Err(error) if error.code() == BusinessCode::ServiceUnavailable));
    server.abort();
    Ok(())
}

#[tokio::test]
async fn test_should_send_feishu_token_redemption_only_once() -> anyhow::Result<()> {
    let (verifier, server) = fixture().await?;
    let result = verifier
        .verify("token-unavailable_1", NONCE, OffsetDateTime::UNIX_EPOCH)
        .await;
    assert!(matches!(result, Err(error) if error.code() == BusinessCode::ServiceUnavailable));
    server.abort();
    Ok(())
}

#[tokio::test]
async fn test_should_resolve_the_same_feishu_subject_used_for_bootstrap() -> anyhow::Result<()> {
    let (verifier, server) = fixture().await?;
    let now = OffsetDateTime::UNIX_EPOCH;
    let identity = verifier.verify("first-admin_1", NONCE, now).await?;
    assert_eq!(
        identity.map(|user| user.subject).as_deref(),
        Some("feishu:feishu-tenant:first-admin")
    );
    assert_eq!(
        verifier
            .bootstrap_subject(EnterpriseProvider::Feishu, "first-admin")
            .as_deref(),
        Some("feishu:feishu-tenant:first-admin")
    );
    assert!(
        verifier
            .bootstrap_subject(EnterpriseProvider::Wecom, "first-admin")
            .is_none()
    );
    assert!(!format!("{verifier:?}").contains(FIXTURE_SECRET));
    assert!(
        verifier
            .verify("first-admin_1", NONCE, now)
            .await?
            .is_none()
    );
    server.abort();
    Ok(())
}

#[tokio::test]
async fn test_should_keep_custom_feishu_ids_consistent_between_callback_and_bootstrap()
-> anyhow::Result<()> {
    let (verifier, server) = fixture().await?;
    let expected = "feishu:feishu-tenant:~bBqUiiSMafNkauL05Zs8c0PoZTwPQKSAu8_1iJse0tI";
    let identity = verifier
        .verify("custom-id_1", NONCE, OffsetDateTime::UNIX_EPOCH)
        .await?;
    assert_eq!(identity.map(|user| user.subject).as_deref(), Some(expected));
    assert_eq!(
        verifier
            .bootstrap_subject(EnterpriseProvider::Feishu, "alice+ops")
            .as_deref(),
        Some(expected)
    );
    assert_ne!(
        verifier
            .bootstrap_subject(EnterpriseProvider::Feishu, "alice_ops")
            .as_deref(),
        Some(expected)
    );
    server.abort();
    Ok(())
}

#[tokio::test]
async fn test_should_reject_feishu_identity_without_matching_tenant_and_user_id()
-> anyhow::Result<()> {
    let (verifier, server) = fixture().await?;
    let now = OffsetDateTime::UNIX_EPOCH;
    for code in [
        "wrong-tenant_2",
        "no-tenant_3",
        "no-user-id_4",
        "resigned_5",
        "wecom_6",
        "dingtalk_7",
        "bad-redirect_8",
    ] {
        assert!(
            verifier.verify(code, NONCE, now).await?.is_none(),
            "unexpected identity for fixture {code}"
        );
    }
    server.abort();
    Ok(())
}

#[tokio::test]
async fn test_should_bind_feishu_authorization_code_to_its_browser_transaction()
-> anyhow::Result<()> {
    let (verifier, server) = fixture().await?;
    let url = verifier
        .authorize_url(EnterpriseProvider::Feishu, "state", NONCE)
        .ok_or_else(|| anyhow::anyhow!("missing authorization URL"))?;
    assert!(!url.contains(NONCE));
    let url = Url::parse(&url)?;
    assert!(
        url.query_pairs()
            .any(|(key, value)| key == "code_challenge" && value == EXPECTED_CHALLENGE)
    );
    let now = OffsetDateTime::UNIX_EPOCH;
    assert!(
        verifier
            .verify("first-admin_bound", OTHER_NONCE, now)
            .await?
            .is_none()
    );
    assert!(
        verifier
            .verify("first-admin_bound", NONCE, now)
            .await?
            .is_some()
    );
    server.abort();
    Ok(())
}

#[tokio::test]
#[ignore = "requires an isolated PostgreSQL harness database bootstrapped for Feishu and Redis"]
async fn test_should_run_feishu_admission_and_returning_totp_over_http_and_pb() -> anyhow::Result<()>
{
    let provider = EnterpriseProvider::Feishu;
    let storage = acceptance::Storage::load(provider)?;
    let (verifier, fixture_server) = fixture().await?;
    let result = acceptance::run_admission(
        &storage,
        provider,
        verifier,
        "feishu:feishu-tenant:first-admin",
        &[
            "wrong-tenant_login",
            "wecom_login",
            "dingtalk_login",
            "bad-redirect_login",
        ],
    )
    .await;
    fixture_server.abort();
    result
}

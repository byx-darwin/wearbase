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
use laravel::{
    config::Env,
    crypt::{Cipher, Encrypter},
};
use prost::Message;
use serde_json::Value;
use tokio::{net::TcpListener, task::JoinHandle};
use volo::net::DefaultIncoming;

use super::*;
use crate::{
    app,
    domain::TotpVerifier,
    proto::{admin::v1, google::rpc},
    volo_adapter::LaravelService,
};

const ORIGIN: &str = "https://admin.example.test";
const LOGIN: &str = "AuthService/CompleteEnterpriseLogin";

#[derive(Clone, Default)]
struct UsedCodes(Arc<Mutex<HashSet<String>>>);

async fn user_token(State(redeemed): State<UsedCodes>, Json(body): Json<Value>) -> FixtureResponse {
    assert_eq!(body["clientId"], "fixture-client");
    assert_eq!(body["clientSecret"], "fixture-secret-for-tests");
    assert_eq!(body["grantType"], "authorization_code");
    let code = body["code"].as_str().unwrap_or_default();
    let (user, _) = code.split_once('/').unwrap_or_default();
    if user == "malformed" {
        return "invalid response".into_response();
    }
    if user == "oversized" {
        return "x".repeat(MAX_RESPONSE_BYTES + 1).into_response();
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
    for code in ["other-tenant/1", "no-tenant/2", "external/3", "wecom/4"] {
        assert!(
            verifier.verify(code, now).await?.is_none(),
            "unexpected identity for fixture {code}"
        );
    }
    let identity = verifier.verify("first-admin/5", now).await?;
    assert_eq!(
        identity.map(|value| value.subject).as_deref(),
        Some("dingtalk:ding-tenant:first-admin")
    );
    assert!(verifier.verify("first-admin/5", now).await?.is_none());
    assert!(
        verifier
            .authorize_url(EnterpriseProvider::Wecom, "state")
            .is_none()
    );
    assert!(
        verifier
            .authorize_url(EnterpriseProvider::Feishu, "state")
            .is_none()
    );
    server.abort();
    Ok(())
}

#[tokio::test]
async fn test_should_fail_closed_when_dingtalk_returns_malformed_or_oversized_data()
-> anyhow::Result<()> {
    let (verifier, server) = fixture().await?;
    for code in ["malformed/1", "oversized/2"] {
        assert!(matches!(
            verifier.verify(code, OffsetDateTime::UNIX_EPOCH).await,
            Err(error) if error.code() == BusinessCode::ServiceUnavailable
        ));
    }
    verifier
        .verify("first-admin/3", OffsetDateTime::UNIX_EPOCH)
        .await?;
    let diagnostic = format!("{verifier:?}");
    assert!(!diagnostic.contains("fixture-secret-for-tests"));
    assert!(!diagnostic.contains("directory-token"));
    server.abort();
    Ok(())
}

struct Browser {
    client: Client,
    address: String,
}

impl Browser {
    async fn json(
        &self,
        rpc: &str,
        body: Value,
        cookie: &str,
        csrf: &str,
    ) -> anyhow::Result<Response> {
        Ok(self
            .client
            .post(format!("{}/api/admin/v1/{rpc}", self.address))
            .header("origin", ORIGIN)
            .header("cookie", cookie)
            .header("x-csrf-token", csrf)
            .json(&body)
            .send()
            .await?)
    }

    async fn start(&self, purpose: &str) -> anyhow::Result<(String, String)> {
        let response = self
            .json("AuthService/StartLogin", json!({"purpose":purpose}), "", "")
            .await?;
        let nonce = cookie(&response, "wb_login_nonce")?;
        let payload = data(response).await?;
        assert_eq!(payload["provider"], "DINGTALK");
        Ok((string_field(&payload, "state")?, nonce))
    }

    async fn callback(&self, state: &str, nonce: &str, code: &str) -> anyhow::Result<Response> {
        self.json(LOGIN, json!({"state":state,"code":code}), nonce, "")
            .await
    }

    async fn bind(&self, user_code: &str) -> anyhow::Result<(Value, String, String)> {
        let (state, nonce) = self.start("LOGIN").await?;
        let response = self.callback(&state, &nonce, user_code).await?;
        assert!(cookie(&response, "wb_session").is_err());
        let login = data(response).await?;
        assert_eq!(login["totpBindingRequired"], true);
        let challenge = string_field(&login, "challenge")?;
        let binding = data(
            self.json(
                "AuthService/BeginTotpBinding",
                json!({"challenge":challenge}),
                "",
                "",
            )
            .await?,
        )
        .await?;
        let code = TotpVerifier::current_code(
            &string_field(&binding, "secret")?,
            OffsetDateTime::now_utc(),
        )
        .ok_or_else(|| anyhow::anyhow!("could not compute TOTP"))?;
        let response = self
            .json(
                "AuthService/VerifyTotp",
                json!({"challenge":challenge,"code":code}),
                "",
                "",
            )
            .await?;
        let session = cookie(&response, "wb_session")?;
        let csrf = cookie(&response, "XSRF-TOKEN")?
            .trim_start_matches("XSRF-TOKEN=")
            .to_owned();
        Ok((data(response).await?, session, csrf))
    }

    async fn session(&self, session: &str) -> anyhow::Result<Response> {
        Ok(self
            .client
            .get(format!("{}/api/admin/v1/session", self.address))
            .header("cookie", session)
            .send()
            .await?)
    }

    async fn pb<M: Message>(
        &self,
        rpc: &str,
        request: M,
        cookie: &str,
    ) -> anyhow::Result<Response> {
        Ok(self
            .client
            .post(format!("{}/pb/admin/v1/{rpc}", self.address))
            .header("origin", ORIGIN)
            .header("cookie", cookie)
            .header("content-type", "application/x-protobuf")
            .body(request.encode_to_vec())
            .send()
            .await?)
    }

    async fn pb_pending(&self, state: String, nonce: &str) -> anyhow::Result<()> {
        let request = v1::CompleteEnterpriseLoginRequest {
            state,
            code: "employee/pb-pending".to_owned(),
        };
        let response = self.pb(LOGIN, request, nonce).await?;
        assert_eq!(response.status(), StatusCode::FORBIDDEN);
        assert!(cookie(&response, "wb_session").is_err());
        let status = rpc::Status::decode(response.bytes().await?)?;
        let details = status
            .details
            .first()
            .ok_or_else(|| anyhow::anyhow!("missing PB error"))?;
        assert_eq!(
            v1::BusinessError::decode(details.value.as_slice())?.code,
            40301
        );
        Ok(())
    }

    async fn bind_employee(&self) -> anyhow::Result<(String, String)> {
        let (state, nonce) = self.start("LOGIN").await?;
        let response = self
            .pb(
                LOGIN,
                v1::CompleteEnterpriseLoginRequest {
                    state,
                    code: "employee/approved".to_owned(),
                },
                &nonce,
            )
            .await?;
        assert!(cookie(&response, "wb_session").is_err());
        let login: v1::CompleteEnterpriseLoginResponse = decode_pb(response).await?;
        assert_eq!(login.totp_binding_required, Some(true));
        let challenge = login
            .challenge
            .ok_or_else(|| anyhow::anyhow!("missing PB TOTP challenge"))?;
        let binding: v1::BeginTotpBindingResponse = decode_pb(
            self.pb(
                "AuthService/BeginTotpBinding",
                v1::BeginTotpBindingRequest {
                    challenge: challenge.clone(),
                },
                "",
            )
            .await?,
        )
        .await?;
        let code = TotpVerifier::current_code(&binding.secret, OffsetDateTime::now_utc())
            .ok_or_else(|| anyhow::anyhow!("could not compute TOTP"))?;
        let response = self
            .pb(
                "AuthService/VerifyTotp",
                v1::VerifyTotpRequest { challenge, code },
                "",
            )
            .await?;
        let session = cookie(&response, "wb_session")?;
        let csrf = cookie(&response, "XSRF-TOKEN")?
            .trim_start_matches("XSRF-TOKEN=")
            .to_owned();
        let employee: v1::VerifyTotpResponse = decode_pb(response).await?;
        assert_eq!(employee.permissions, ["user:read"]);
        let view: v1::GetSessionResponse = decode_pb(
            self.pb("AuthService/GetSession", v1::GetSessionRequest {}, &session)
                .await?,
        )
        .await?;
        assert_eq!(view.user_id, employee.user_id);
        let view = data(self.session(&session).await?).await?;
        assert_eq!(view["userId"], employee.user_id);
        Ok((session, csrf))
    }
}

fn cookie(response: &Response, name: &str) -> anyhow::Result<String> {
    response
        .headers()
        .get_all("set-cookie")
        .iter()
        .filter_map(|value| value.to_str().ok())
        .filter_map(|value| value.split(';').next())
        .find(|value| {
            value
                .split_once('=')
                .is_some_and(|(key, value)| key == name && !value.is_empty())
        })
        .map(ToOwned::to_owned)
        .ok_or_else(|| anyhow::anyhow!("missing {name} cookie"))
}

async fn data(response: Response) -> anyhow::Result<Value> {
    let status = response.status();
    let mut payload: Value = response.json().await?;
    assert_eq!(
        status,
        StatusCode::OK,
        "business outcome: {}",
        payload["msg"]
    );
    assert_eq!(payload["code"], 200);
    Ok(payload["data"].take())
}

async fn decode_pb<M: Message + Default>(response: Response) -> anyhow::Result<M> {
    assert_eq!(response.status(), StatusCode::OK);
    Ok(M::decode(response.bytes().await?)?)
}

fn string_field(payload: &Value, field: &str) -> anyhow::Result<String> {
    payload[field]
        .as_str()
        .map(ToOwned::to_owned)
        .ok_or_else(|| anyhow::anyhow!("missing field {field}"))
}

async fn rejected(response: Response, status: StatusCode, code: i32) -> anyhow::Result<()> {
    assert_eq!(response.status(), status);
    assert!(cookie(&response, "wb_session").is_err());
    assert_eq!(response.json::<Value>().await?["code"], code);
    Ok(())
}

async fn wearbase_server(
    verifier: DingtalkIdentityVerifier,
) -> anyhow::Result<(Browser, JoinHandle<()>)> {
    let key = Encrypter::generate_key(Cipher::Aes256Cbc);
    let dsn = std::env::var("WEARBASE_DINGTALK_TEST_DATABASE_URL")?;
    let redis = std::env::var("WEARBASE_DINGTALK_TEST_REDIS_URL")?;
    let target = Url::parse(&dsn).map_err(|_| anyhow::anyhow!("invalid database URL"))?;
    anyhow::ensure!(
        target.host_str() == Some("127.0.0.1") && target.path().starts_with("/wearbase_it_"),
        "expected a PostgreSQL harness database"
    );
    let env = Env::from_iter([
        ("APP_ENV", "testing"),
        ("APP_KEY", &key),
        ("PUBLIC_ORIGIN", ORIGIN),
        ("DATABASE_URL", &dsn),
        ("REDIS_URL", &redis),
        ("STORE_DRIVER", "sql"),
        ("SESSION_DRIVER", "memory"),
        ("QUEUE_CONNECTION", "sync"),
        ("ENTERPRISE_PROVIDER", "dingtalk"),
        ("DINGTALK_CORP_ID", "ding-tenant"),
        ("DINGTALK_CLIENT_ID", "fixture-client"),
        ("DINGTALK_CLIENT_SECRET", "fixture-secret-for-tests"),
    ]);
    let app = app::configure_with_verifier(env, |_, _| Arc::new(verifier))?.try_create()?;
    let listener = TcpListener::bind(("127.0.0.1", 0)).await?;
    let browser = Browser {
        client: Client::new(),
        address: format!("http://{}", listener.local_addr()?),
    };
    let server = tokio::spawn(async move {
        let result = volo_http::server::Server::new(LaravelService(app.into_router()))
            .run(DefaultIncoming::from(listener))
            .await;
        assert!(result.is_ok());
    });
    Ok((browser, server))
}

async fn submit_application(browser: &Browser) -> anyhow::Result<String> {
    let (state, nonce) = browser.start("APPLY").await?;
    rejected(
        browser
            .callback("wrong-state", &nonce, "employee/apply")
            .await?,
        StatusCode::UNAUTHORIZED,
        40103,
    )
    .await?;
    rejected(
        browser
            .callback(&state, "wb_login_nonce=wrong-browser", "employee/apply")
            .await?,
        StatusCode::UNAUTHORIZED,
        40103,
    )
    .await?;
    let (state, nonce) = browser.start("APPLY").await?;
    let verification = data(browser.callback(&state, &nonce, "employee/apply").await?).await?;
    rejected(
        browser.callback(&state, &nonce, "employee/apply").await?,
        StatusCode::UNAUTHORIZED,
        40103,
    )
    .await?;
    let application = data(
        browser
            .json(
                "AccessService/Apply",
                json!({
                    "applicationProof":verification["applicationProof"], "displayName":"员工"
                }),
                "",
                "",
            )
            .await?,
    )
    .await?;
    assert_eq!(application["status"], "PENDING");

    string_field(&application, "applicationId")
}

#[tokio::test]
#[ignore = "requires an isolated PostgreSQL harness database bootstrapped for DingTalk and Redis"]
async fn test_should_run_dingtalk_admission_from_bootstrap_to_logout_over_http_and_pb()
-> anyhow::Result<()> {
    if std::env::var_os("WEARBASE_DINGTALK_TEST_DATABASE_URL").is_none()
        && std::env::var_os("WEARBASE_DINGTALK_TEST_REDIS_URL").is_none()
    {
        eprintln!(
            "DingTalk acceptance skipped; set WEARBASE_TEST_DINGTALK_FLOW=1 in pg_concurrency.py"
        );
        return Ok(());
    }
    let (verifier, fixture_server) = fixture().await?;
    let (browser, server) = wearbase_server(verifier).await?;

    let (admin, admin_session, admin_csrf) = browser.bind("first-admin/initial").await?;
    assert_eq!(admin["userId"], "dingtalk:ding-tenant:first-admin");
    assert!(
        admin["permissions"]
            .as_array()
            .is_some_and(|permissions| permissions.contains(&json!("access:review")))
    );
    let application_id = submit_application(&browser).await?;

    let (state, nonce) = browser.start("LOGIN").await?;
    rejected(
        browser
            .callback(&state, &nonce, "employee/json-pending")
            .await?,
        StatusCode::FORBIDDEN,
        40301,
    )
    .await?;
    let (state, nonce) = browser.start("LOGIN").await?;
    browser.pb_pending(state, &nonce).await?;
    for code in [
        "other-tenant/login",
        "external/login",
        "wecom/login",
        "employee/apply",
    ] {
        let (state, nonce) = browser.start("LOGIN").await?;
        rejected(
            browser.callback(&state, &nonce, code).await?,
            StatusCode::UNAUTHORIZED,
            40101,
        )
        .await?;
    }

    let reviewed = data(browser.json("AccessService/Review", json!({
        "applicationId":application_id, "decision":"APPROVE", "roleId":"viewer", "expectedRevision":"1"
    }), &admin_session, &admin_csrf).await?).await?;
    assert_eq!(reviewed["status"], "APPROVED");
    let (session, csrf) = browser.bind_employee().await?;
    let logout = browser
        .json("AuthService/Logout", json!({}), &session, &csrf)
        .await?;
    assert_eq!(logout.status(), StatusCode::OK);
    rejected(
        browser.session(&session).await?,
        StatusCode::UNAUTHORIZED,
        40101,
    )
    .await?;
    let (state, nonce) = browser.start("LOGIN").await?;
    let returning = data(
        browser
            .callback(&state, &nonce, "employee/returning")
            .await?,
    )
    .await?;
    assert_eq!(returning["totpBindingRequired"], false);
    server.abort();
    fixture_server.abort();
    Ok(())
}

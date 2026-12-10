#![allow(
    clippy::indexing_slicing,
    reason = "JSON value indexing in protocol assertions reports missing keys as null"
)]

use std::{sync::Arc, time::Duration};

use laravel::{
    config::Env,
    crypt::{Cipher, Encrypter},
};
use prost::Message;
use reqwest::{Client, Response, StatusCode, Url};
use secrecy::{ExposeSecret, SecretString};
use serde_json::{Value, json};
use time::OffsetDateTime;
use tokio::{net::TcpListener, task::JoinHandle};
use volo::net::DefaultIncoming;

use super::{EnterpriseProvider, IdentityVerifier};
use crate::{
    app,
    domain::{TotpVerifier, totp::PERIOD_SECONDS},
    proto::{admin::v1, google::rpc},
    service::{Clock, FixedClock},
    volo_adapter::LaravelService,
};

pub(super) const ORIGIN: &str = "https://admin.example.test";
const LOGIN: &str = "AuthService/CompleteEnterpriseLogin";

struct BoundEmployee {
    cookie: String,
    csrf: String,
    secret: SecretString,
}

struct Browser {
    client: Client,
    address: String,
    provider: EnterpriseProvider,
    clock: Arc<FixedClock>,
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
        assert_eq!(payload["provider"], self.provider.name());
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
        let code =
            TotpVerifier::current_code(&string_field(&binding, "secret")?, self.clock.now_utc())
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
            code: "employee_pb-pending".to_owned(),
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

    async fn bind_employee(&self) -> anyhow::Result<BoundEmployee> {
        let (state, nonce) = self.start("LOGIN").await?;
        let response = self
            .pb(
                LOGIN,
                v1::CompleteEnterpriseLoginRequest {
                    state,
                    code: "employee_approved".to_owned(),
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
        let binding_time = self.clock.now_utc();
        let code = TotpVerifier::current_code(&binding.secret, binding_time)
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
        Ok(BoundEmployee {
            cookie: session,
            csrf,
            secret: SecretString::from(binding.secret),
        })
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

pub(super) struct Storage {
    database_url: String,
    redis_url: String,
    expected_identity: String,
}

impl Storage {
    pub(super) fn load(provider: EnterpriseProvider) -> anyhow::Result<Self> {
        let database = format!("WEARBASE_{provider}_TEST_DATABASE_URL");
        let redis = format!("WEARBASE_{provider}_TEST_REDIS_URL");
        let database_url = std::env::var(&database)
            .map_err(|_| anyhow::anyhow!("{database} must be provided by pg_concurrency.py"))?;
        let redis_url = std::env::var(&redis)
            .map_err(|_| anyhow::anyhow!("{redis} must be provided by pg_concurrency.py"))?;
        let run_id = std::env::var(format!("WEARBASE_{provider}_TEST_RUN_ID"))?;
        let target =
            Url::parse(&database_url).map_err(|_| anyhow::anyhow!("invalid database URL"))?;
        let redis_target =
            Url::parse(&redis_url).map_err(|_| anyhow::anyhow!("invalid Redis URL"))?;
        let db_name = target.path().trim_start_matches('/');
        let run_suffix = run_id
            .strip_prefix("wearbase-run-")
            .filter(|value| value.len() == 16 && value.bytes().all(|byte| byte.is_ascii_hexdigit()))
            .ok_or_else(|| anyhow::anyhow!("missing PostgreSQL run marker"))?;
        anyhow::ensure!(
            matches!(target.host_str(), Some("127.0.0.1" | "localhost"))
                && matches!(target.scheme(), "postgres" | "postgresql")
                && target.query().is_none()
                && target.fragment().is_none()
                && db_name == format!("wearbase_it_{run_suffix}")
                && target.username() == format!("wb_it_{run_suffix}"),
            "expected a local run-owned PostgreSQL harness database"
        );
        anyhow::ensure!(
            matches!(redis_target.host_str(), Some("127.0.0.1" | "localhost"))
                && matches!(redis_target.scheme(), "redis" | "rediss"),
            "expected a local Redis fixture"
        );
        Ok(Self {
            expected_identity: format!("{}:{db_name}:{run_id}", target.username()),
            database_url,
            redis_url,
        })
    }
}

async fn wearbase_server(
    storage: &Storage,
    provider: EnterpriseProvider,
    verifier: impl IdentityVerifier + 'static,
) -> anyhow::Result<(Browser, JoinHandle<()>)> {
    let key = Encrypter::generate_key(Cipher::Aes256Cbc);
    let env = Env::from_iter([
        ("APP_ENV", "testing"),
        ("APP_KEY", &key),
        ("PUBLIC_ORIGIN", ORIGIN),
        ("DATABASE_URL", &storage.database_url),
        ("REDIS_URL", &storage.redis_url),
        ("STORE_DRIVER", "sql"),
        ("SESSION_DRIVER", "memory"),
        ("QUEUE_CONNECTION", "sync"),
        ("ENTERPRISE_PROVIDER", provider.name()),
    ]);
    let clock = Arc::new(FixedClock::new(OffsetDateTime::now_utc()));
    let test_clock: Arc<dyn Clock> = clock.clone();
    let app =
        app::configure_with_runtime(env, |_, _| Arc::new(verifier), test_clock)?.try_create()?;
    let identity: Option<String> = app
        .scope(async || {
            laravel::db::query!(
                "SELECT current_user || ':' || current_database() || ':' || run_id FROM \
                 wearbase_test_run WHERE (SELECT count(*) FROM wearbase_test_run) = 1"
            )
            .use_write_connection()
            .scalar()
            .await
        })
        .await
        .map_err(|_| anyhow::anyhow!("could not verify the PostgreSQL fixture connection"))?;
    anyhow::ensure!(
        identity.as_deref() == Some(&storage.expected_identity),
        "PostgreSQL fixture connection did not match the run marker"
    );
    let listener = TcpListener::bind(("127.0.0.1", 0)).await?;
    let browser = Browser {
        client: Client::builder().timeout(Duration::from_secs(5)).build()?,
        address: format!("http://{}", listener.local_addr()?),
        provider,
        clock,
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
            .callback("wrong-state", &nonce, "employee_apply")
            .await?,
        StatusCode::UNAUTHORIZED,
        40103,
    )
    .await?;
    rejected(
        browser
            .callback(&state, "wb_login_nonce=wrong-browser", "employee_apply")
            .await?,
        StatusCode::UNAUTHORIZED,
        40103,
    )
    .await?;
    let (state, nonce) = browser.start("APPLY").await?;
    let verification = data(browser.callback(&state, &nonce, "employee_apply").await?).await?;
    rejected(
        browser.callback(&state, &nonce, "employee_apply").await?,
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

pub(super) async fn run_admission(
    storage: &Storage,
    provider: EnterpriseProvider,
    verifier: impl IdentityVerifier + 'static,
    admin_subject: &str,
    rejected_codes: &[&str],
) -> anyhow::Result<()> {
    let (browser, server) = wearbase_server(storage, provider, verifier).await?;
    let (admin, admin_session, admin_csrf) = browser.bind("first-admin_initial").await?;
    assert_eq!(admin["userId"], admin_subject);
    assert!(
        admin["permissions"]
            .as_array()
            .is_some_and(|permissions| permissions.contains(&json!("access:review")))
    );
    let application_id = submit_application(&browser).await?;

    let (state, nonce) = browser.start("LOGIN").await?;
    rejected(
        browser
            .callback(&state, &nonce, "employee_json-pending")
            .await?,
        StatusCode::FORBIDDEN,
        40301,
    )
    .await?;
    let (state, nonce) = browser.start("LOGIN").await?;
    browser.pb_pending(state, &nonce).await?;
    for code in rejected_codes.iter().copied().chain(["employee_apply"]) {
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
    let employee = browser.bind_employee().await?;
    let session = employee.cookie;
    let csrf = employee.csrf;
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
    browser
        .clock
        .advance(time::Duration::seconds(PERIOD_SECONDS));
    let (state, nonce) = browser.start("LOGIN").await?;
    let returning = data(
        browser
            .callback(&state, &nonce, "employee_returning")
            .await?,
    )
    .await?;
    assert_eq!(returning["totpBindingRequired"], false);
    let challenge = string_field(&returning, "challenge")?;
    let code = TotpVerifier::current_code(employee.secret.expose_secret(), browser.clock.now_utc())
        .ok_or_else(|| anyhow::anyhow!("could not compute returning TOTP"))?;
    let response = browser
        .json(
            "AuthService/VerifyTotp",
            json!({"challenge":challenge,"code":code}),
            "",
            "",
        )
        .await?;
    let new_session = cookie(&response, "wb_session")?;
    assert_ne!(new_session, session);
    let signed_in = data(response).await?;
    assert_eq!(signed_in["permissions"], json!(["user:read"]));
    let current = data(browser.session(&new_session).await?).await?;
    assert_eq!(current["userId"], signed_in["userId"]);
    server.abort();
    Ok(())
}

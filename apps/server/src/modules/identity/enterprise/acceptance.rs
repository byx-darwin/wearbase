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
    domain::TotpVerifier,
    modules::identity::totp::PERIOD_SECONDS,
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
    app: laravel::Application,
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
        self.pb_with_csrf(rpc, request, cookie, "").await
    }

    async fn pb_with_csrf<M: Message>(
        &self,
        rpc: &str,
        request: M,
        cookie: &str,
        csrf: &str,
    ) -> anyhow::Result<Response> {
        Ok(self
            .client
            .post(format!("{}/pb/admin/v1/{rpc}", self.address))
            .header("origin", ORIGIN)
            .header("cookie", cookie)
            .header("x-csrf-token", csrf)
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
        ("WEARBASE_INTEGRATION_FIXTURES", "true"),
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
        app: app.clone(),
    };
    let server = tokio::spawn(async move {
        let result = volo_http::server::Server::new(LaravelService(app::router(app)))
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
    let rotated =
        test_rotate_employee_authenticator(&browser, &employee, &admin_session, &admin_csrf)
            .await?;
    test_verify_employee_email(&browser, &employee, &admin_session, &admin_csrf).await?;
    let renewed = replace_fixture_session(&browser, &employee, &rotated).await?;
    test_role_grant_scope(
        &browser,
        &admin_session,
        &admin_csrf,
        &renewed,
        rotated.expose_secret(),
    )
    .await?;
    server.abort();
    Ok(())
}

async fn replace_fixture_session(
    browser: &Browser,
    employee: &BoundEmployee,
    rotated: &SecretString,
) -> anyhow::Result<BoundEmployee> {
    let session = &employee.cookie;
    let csrf = &employee.csrf;
    let logout = browser
        .json("AuthService/Logout", json!({}), session, csrf)
        .await?;
    assert_eq!(logout.status(), StatusCode::OK);
    rejected(
        browser.session(session).await?,
        StatusCode::UNAUTHORIZED,
        40101,
    )
    .await?;
    let renewed = login_again(
        browser,
        rotated.expose_secret(),
        Some(employee.secret.expose_secret()),
        "employee_returning",
    )
    .await?;
    assert_ne!(&renewed.cookie, session);
    Ok(renewed)
}

async fn login_again(
    browser: &Browser,
    secret: &str,
    invalid_secret: Option<&str>,
    provider_code: &str,
) -> anyhow::Result<BoundEmployee> {
    browser
        .clock
        .advance(time::Duration::seconds(PERIOD_SECONDS));
    let (state, nonce) = browser.start("LOGIN").await?;
    let returning = data(browser.callback(&state, &nonce, provider_code).await?).await?;
    assert_eq!(returning["totpBindingRequired"], false);
    let challenge = string_field(&returning, "challenge")?;
    if let Some(invalid_secret) = invalid_secret {
        rejected(
            browser
                .json(
                    "AuthService/VerifyTotp",
                    json!({"challenge":challenge,"code":current_totp(invalid_secret, browser)?}),
                    "",
                    "",
                )
                .await?,
            StatusCode::UNAUTHORIZED,
            40104,
        )
        .await?;
    }
    let code = current_totp(secret, browser)?;
    let response = browser
        .json(
            "AuthService/VerifyTotp",
            json!({"challenge":challenge,"code":code}),
            "",
            "",
        )
        .await?;
    let session = cookie(&response, "wb_session")?;
    let csrf = cookie(&response, "XSRF-TOKEN")?;
    let signed_in = data(response).await?;
    let current = data(browser.session(&session).await?).await?;
    assert_eq!(current["userId"], signed_in["userId"]);
    Ok(BoundEmployee {
        cookie: session,
        csrf: csrf.trim_start_matches("XSRF-TOKEN=").to_owned(),
        secret: SecretString::from(secret.to_owned()),
    })
}

fn current_totp(secret: &str, browser: &Browser) -> anyhow::Result<String> {
    TotpVerifier::current_code(secret, browser.clock.now_utc())
        .ok_or_else(|| anyhow::anyhow!("could not compute TOTP"))
}

async fn test_rotate_employee_authenticator(
    browser: &Browser,
    employee: &BoundEmployee,
    admin_session: &str,
    admin_csrf: &str,
) -> anyhow::Result<SecretString> {
    const START: &str = "AuthService/StartTotpReplacement";
    const BEGIN: &str = "AuthService/BeginTotpReplacement";
    const CONFIRM: &str = "AuthService/ConfirmTotpReplacement";
    browser
        .clock
        .advance(time::Duration::seconds(PERIOD_SECONDS));
    let start = browser
        .json(START, json!({}), &employee.cookie, &employee.csrf)
        .await?;
    let nonce = cookie(&start, "wb_totp_replacement_nonce")?;
    let callback_cookie = format!("{}; {nonce}", employee.cookie);
    let start = data(start).await?;
    let reauth: v1::VerifyTotpReplacementIdentityResponse = decode_pb(
        browser
            .pb_with_csrf(
                "AuthService/VerifyTotpReplacementIdentity",
                v1::CompleteEnterpriseLoginRequest {
                    state: string_field(&start, "state")?,
                    code: "employee_rotate".to_owned(),
                },
                &callback_cookie,
                &employee.csrf,
            )
            .await?,
    )
    .await?;
    let request = json!({
        "challenge":reauth.challenge
    });
    rejected(
        browser
            .json(BEGIN, request.clone(), admin_session, admin_csrf)
            .await?,
        StatusCode::UNAUTHORIZED,
        40103,
    )
    .await?;
    let pending = data(
        browser
            .json(BEGIN, request, &employee.cookie, &employee.csrf)
            .await?,
    )
    .await?;

    let new_secret = SecretString::from(string_field(&pending, "secret")?);
    let request = v1::ConfirmTotpReplacementRequest {
        ticket: string_field(&pending, "ticket")?,
        ..Default::default()
    };
    let (first, second) = tokio::join!(
        browser.pb_with_csrf(CONFIRM, request.clone(), &employee.cookie, &employee.csrf),
        browser.pb_with_csrf(CONFIRM, request, &employee.cookie, &employee.csrf),
    );
    let first = first?;
    let second = second?;
    let (ok, refused) = if first.status() == StatusCode::OK {
        (first, second)
    } else {
        (second, first)
    };
    assert!(ok.headers().get("x-request-id").is_some());
    assert_eq!(
        ok.headers()
            .get("cache-control")
            .and_then(|value| value.to_str().ok()),
        Some("no-store")
    );
    let _: v1::ConfirmTotpReplacementResponse = decode_pb(ok).await?;
    assert_eq!(refused.status(), StatusCode::UNAUTHORIZED);
    let status = rpc::Status::decode(refused.bytes().await?)?;
    let detail = status
        .details
        .first()
        .ok_or_else(|| anyhow::anyhow!("missing replacement refusal detail"))?;
    assert_eq!(
        v1::BusinessError::decode(detail.value.as_slice())?.code,
        40103
    );
    Ok(new_secret)
}

async fn test_verify_employee_email(
    browser: &Browser,
    account: &BoundEmployee,
    admin_session: &str,
    admin_csrf: &str,
) -> anyhow::Result<()> {
    const GET: &str = "ProfileService/GetEmail";
    const SEND: &str = "ProfileService/SendEmailCode";
    const VERIFY: &str = "ProfileService/ConfirmEmail";
    const EMAIL: &str = "success@smtp.example.test";
    browser
        .app
        .scope(async || {
            let provider = i32::from(v1::IntegrationProvider::Smtp);
            laravel::db::query!(
                "INSERT INTO admin_integration_configs (provider, credential_ref, revision)
             VALUES ({provider}, 'fixture', 1)"
            )
            .insert()
            .await
        })
        .await
        .map_err(|_| anyhow::anyhow!("could not configure fixture SMTP"))?;
    let previous = data(browser.json(GET, json!({}), &account.cookie, "").await?).await?;
    assert_eq!(previous["email"], Value::Null);
    let request = json!({ "email": EMAIL });
    let response = data(
        browser
            .json(SEND, request.clone(), &account.cookie, &account.csrf)
            .await?,
    )
    .await?;
    assert!(response.get("code").is_none());
    let challenge = string_field(&response, "challenge")?;
    let cooldown = browser
        .json(SEND, request, &account.cookie, &account.csrf)
        .await?;
    assert_eq!(
        cooldown
            .headers()
            .get("retry-after")
            .and_then(|value| value.to_str().ok()),
        Some("60")
    );
    rejected(cooldown, StatusCode::TOO_MANY_REQUESTS, 42901).await?;
    let code = read_fixture_email_code(browser, EMAIL).await?;
    let request = v1::ConfirmProfileEmailRequest {
        challenge: challenge.clone(),
        code,
    };
    rejected(
        browser
            .json(
                VERIFY,
                json!({"challenge":challenge,"code":request.code}),
                admin_session,
                admin_csrf,
            )
            .await?,
        StatusCode::UNAUTHORIZED,
        40103,
    )
    .await?;
    let confirmed: v1::GetProfileEmailResponse = decode_pb(
        browser
            .pb_with_csrf(VERIFY, request, &account.cookie, &account.csrf)
            .await?,
    )
    .await?;
    assert_eq!(confirmed.email.as_deref(), Some(EMAIL));
    let confirmed = data(browser.json(GET, json!({}), &account.cookie, "").await?).await?;
    assert_eq!(confirmed["email"], EMAIL);
    let private = data(browser.json(GET, json!({}), admin_session, "").await?).await?;
    assert_eq!(private["email"], Value::Null);
    Ok(())
}

async fn read_fixture_email_code(browser: &Browser, target: &str) -> anyhow::Result<String> {
    browser
        .app
        .scope(async || {
            let ciphertext: String =
                laravel::db::query!("SELECT encrypted_state FROM admin_profile_emails")
                    .use_write_connection()
                    .scalar()
                    .await
                    .map_err(|_| anyhow::anyhow!("could not read the email fixture"))?
                    .ok_or_else(|| anyhow::anyhow!("missing pending email"))?;
            assert!(!ciphertext.contains(target));
            let cleartext = laravel::crypt::decrypt_string(&ciphertext)
                .map_err(|_| anyhow::anyhow!("could not decrypt the email fixture"))?;
            let payload: Value = serde_json::from_str(&cleartext)?;
            string_field(&payload["pending"], "code")
        })
        .await
}

async fn test_role_grant_scope(
    browser: &Browser,
    admin_session: &str,
    admin_csrf: &str,
    viewer: &BoundEmployee,
    viewer_secret: &str,
) -> anyhow::Result<()> {
    let policy = browser.json("SecurityService/SetStepUpPolicy",
        json!({"operation":"SET_ROLE_PERMISSIONS","required":false,"ttlSeconds":120,"expectedRevision":"1"}),
        admin_session, admin_csrf).await?;
    let _ = data(policy).await?;
    let mut request = v1::SetRolePermissionsRequest {
        role_id: "viewer".to_owned(),
        permissions: vec![
            "user:read".to_owned(),
            "user:role:assign".to_owned(),
            "role:read".to_owned(),
        ],
        expected_revision: 1,
        grant_scope: Some(v1::RoleGrantScope {
            role_ids: vec![],
            inherited: false,
        }),
        ..v1::SetRolePermissionsRequest::default()
    };
    let saved = commit_role_scope(browser, admin_session, admin_csrf, request.clone()).await?;
    assert!(
        saved
            .grant_scope
            .is_some_and(|scope| scope.role_ids.is_empty())
    );
    let user = data(browser.session(&viewer.cookie).await?).await?;
    let viewer_id = string_field(&user, "userId")?;
    let directory = data(
        browser
            .json("IamService/ListUsers", json!({}), admin_session, admin_csrf)
            .await?,
    )
    .await?;
    let member = directory["items"]
        .as_array()
        .and_then(|rows| rows.iter().find(|row| row["userId"] == viewer_id))
        .ok_or_else(|| anyhow::anyhow!("approved member missing from directory"))?;
    let revision = string_field(member, "revision")?;
    assert_eq!(revision, "2");
    rejected(
        browser
            .json(
                "IamService/AssignRole",
                json!({"userId":viewer_id,"roleId":"viewer","expectedRevision":revision}),
                &viewer.cookie,
                &viewer.csrf,
            )
            .await?,
        StatusCode::FORBIDDEN,
        40302,
    )
    .await?;

    request.expected_revision = saved.revision;
    request.grant_scope = None;
    request.rpc_scope = Some(v1::RoleRpcScope {
        rpc_names: vec!["IamService/ListRoles".to_owned()],
        inherited: false,
    });
    let saved = commit_role_scope(browser, admin_session, admin_csrf, request).await?;
    assert!(
        saved
            .rpc_scope
            .is_some_and(|scope| scope.rpc_names == ["IamService/ListRoles"])
    );
    rejected(
        browser.session(&viewer.cookie).await?,
        StatusCode::UNAUTHORIZED,
        40101,
    )
    .await?;
    let viewer = login_again(browser, viewer_secret, None, "employee_rpc").await?;
    let allowed = browser
        .pb(
            "IamService/ListRoles",
            v1::ListRolesRequest::default(),
            &viewer.cookie,
        )
        .await?;
    let _: v1::ListRolesResponse = decode_pb(allowed).await?;
    let refused = browser
        .pb(
            "IamService/ListUsers",
            v1::ListUsersRequest::default(),
            &viewer.cookie,
        )
        .await?;
    assert_pb_scope_denial(refused).await
}

async fn commit_role_scope(
    browser: &Browser,
    admin_session: &str,
    admin_csrf: &str,
    mut request: v1::SetRolePermissionsRequest,
) -> anyhow::Result<v1::SetRolePermissionsResponse> {
    const METHOD: &str = "IamService/SetRolePermissions";
    let preview = browser
        .json(
            METHOD,
            serde_json::to_value(&request)?,
            admin_session,
            admin_csrf,
        )
        .await?;
    assert_eq!(preview.status(), StatusCode::CONFLICT);
    let preview: Value = preview.json().await?;
    assert_eq!(preview["code"], 40901);
    request.confirmation_token = Some(string_field(&preview["data"], "confirmationToken")?);
    let write = browser
        .pb_with_csrf(METHOD, request, admin_session, admin_csrf)
        .await?;
    decode_pb(write).await
}

async fn assert_pb_scope_denial(refused: Response) -> anyhow::Result<()> {
    assert_eq!(refused.status(), StatusCode::FORBIDDEN);
    let status = rpc::Status::decode(refused.bytes().await?)?;
    let details = status
        .details
        .first()
        .ok_or_else(|| anyhow::anyhow!("missing RPC scope refusal detail"))?;
    assert_eq!(
        v1::BusinessError::decode(details.value.as_slice())?.code,
        40302
    );
    Ok(())
}

async fn sms_fixture_browser() -> anyhow::Result<(Browser, JoinHandle<()>)> {
    let key = Encrypter::generate_key(Cipher::Aes256Cbc);
    let env = Env::from_iter([
        ("APP_ENV", "testing"),
        ("APP_KEY", key.as_str()),
        ("PUBLIC_ORIGIN", ORIGIN),
        ("SESSION_DRIVER", "memory"),
        ("QUEUE_CONNECTION", "sync"),
        ("ENTERPRISE_PROVIDER", "mock"),
        ("WEARBASE_INTEGRATION_FIXTURES", "true"),
    ]);
    let clock = Arc::new(FixedClock::new(OffsetDateTime::now_utc()));
    let test_clock: Arc<dyn Clock> = clock.clone();
    let app = app::configure_with_runtime(
        env,
        |_, _| Arc::new(crate::domain::MockEnterpriseProvider),
        test_clock,
    )?
    .try_create()?;
    let listener = TcpListener::bind(("127.0.0.1", 0)).await?;
    let browser = Browser {
        client: Client::builder().timeout(Duration::from_secs(5)).build()?,
        address: format!("http://{}", listener.local_addr()?),
        provider: EnterpriseProvider::Feishu,
        clock,
        app: app.clone(),
    };
    let server = tokio::spawn(async move {
        let result = volo_http::server::Server::new(LaravelService(app::router(app)))
            .run(DefaultIncoming::from(listener))
            .await;
        assert!(result.is_ok());
    });
    Ok((browser, server))
}

async fn configure_sms_fixture(
    browser: &Browser,
    cookie: &str,
    csrf: &str,
) -> anyhow::Result<String> {
    for (rpc, request) in [
        (
            "SecurityService/SetStepUpPolicy",
            json!({"operation":"SET_ALIYUN_SMS_CONFIG","required":false,
            "ttlSeconds":120,"expectedRevision":"1"}),
        ),
        (
            "NotificationService/SetChannelConfig",
            json!({"provider":"ALIYUN_SMS","credentialRef":"fixture","expectedRevision":"0"}),
        ),
        (
            "NotificationService/SaveTemplate",
            json!({"expectedRevision":"0","template":{
                "provider":"ALIYUN_SMS","templateId":"fixture-otp","providerTemplateId":"SMS_123456",
                "text":"验证码 {{code}}","variables":["code"],
            }}),
        ),
    ] {
        data(browser.json(rpc, request, cookie, csrf).await?).await?;
    }
    let scene = data(
        browser
            .json(
                "NotificationService/SaveSmsScene",
                json!({"expectedRevision":"0","scene":{
                    "name":"本地验证码测试","provider":"ALIYUN_SMS","templateId":"fixture-otp",
                    "ttlSeconds":30,"resendSeconds":1,"maxAttempts":2,
                }}),
                cookie,
                csrf,
            )
            .await?,
    )
    .await?;
    string_field(&scene, "id")
}

#[tokio::test]
async fn test_should_deliver_and_consume_a_session_bound_sms_fixture_code() -> anyhow::Result<()> {
    let (browser, server) = sms_fixture_browser().await?;
    let state = browser.app.resolve::<crate::service::AppState>().await;
    let account = async || {
        let permissions = vec![crate::domain::Permission::NotificationTest];
        let (token, _, csrf) = state
            .store
            .create_session(
                "admin",
                permissions,
                browser.clock.now_utc() + time::Duration::hours(1),
            )
            .await
            .map_err(|_| anyhow::anyhow!("could not create fixture session"))?;
        Ok::<_, anyhow::Error>((format!("wb_session={token}"), csrf))
    };
    let (cookie, csrf) = account().await?;
    let (second_cookie, second_csrf) = account().await?;
    let scene = configure_sms_fixture(&browser, &cookie, &csrf).await?;
    let start = "NotificationService/StartSmsSceneTest";
    let verify = "NotificationService/VerifySmsSceneTest";
    let issue = json!({"sceneId":scene,"target":"13800000000"});
    let response = data(browser.json(start, issue.clone(), &cookie, &csrf).await?).await?;
    let challenge = string_field(&response, "challengeId")?;
    assert_eq!(response.as_object().map(serde_json::Map::len), Some(3));
    let received = state
        .integrations
        .read_delivered_sms_test_code(&challenge)
        .ok_or_else(|| anyhow::anyhow!("local carrier did not capture the delivered code"))?;
    let proof = v1::VerifySmsSceneTestRequest {
        scene_id: scene.clone(),
        challenge_id: challenge,
        code: received.expose_secret().to_owned(),
    };
    let wrong = if proof.code == "000000" {
        "000001"
    } else {
        "000000"
    };
    rejected(
        browser
            .json(
                verify,
                json!({"sceneId":scene,"challengeId":proof.challenge_id,"code":wrong}),
                &cookie,
                &csrf,
            )
            .await?,
        StatusCode::BAD_REQUEST,
        40001,
    )
    .await?;
    rejected(
        browser
            .json(verify, json!(proof), &second_cookie, &second_csrf)
            .await?,
        StatusCode::UNAUTHORIZED,
        40103,
    )
    .await?;
    let approved: v1::VerifySmsSceneTestResponse = decode_pb(
        browser
            .pb_with_csrf(verify, proof.clone(), &cookie, &csrf)
            .await?,
    )
    .await?;
    assert!(approved.verified);
    rejected(
        browser.json(verify, json!(proof), &cookie, &csrf).await?,
        StatusCode::UNAUTHORIZED,
        40103,
    )
    .await?;

    browser.clock.advance(time::Duration::seconds(2));
    let replacement = data(browser.json(start, issue, &cookie, &csrf).await?).await?;
    let replacement = string_field(&replacement, "challengeId")?;
    assert_ne!(replacement, proof.challenge_id);
    let received = state
        .integrations
        .read_delivered_sms_test_code(&replacement)
        .ok_or_else(|| anyhow::anyhow!("missing replacement carrier delivery"))?;
    browser.clock.advance(time::Duration::seconds(30));
    rejected(
        browser
            .json(
                verify,
                json!({"sceneId":scene,"challengeId":replacement,"code":received.expose_secret()}),
                &cookie,
                &csrf,
            )
            .await?,
        StatusCode::UNAUTHORIZED,
        40103,
    )
    .await?;
    server.abort();
    anyhow::ensure!(
        server.await.is_err_and(|error| error.is_cancelled()),
        "fixture listener exited unexpectedly"
    );
    Ok(())
}

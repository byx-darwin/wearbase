use http::Method;
use reqwest::{Client, StatusCode, Url};
use secrecy::{ExposeSecret, SecretString};
use serde::Deserialize;
use time::OffsetDateTime;
use tokio::sync::Mutex;

use super::{
    EnterpriseIdentity, EnterpriseProvider, IdentityVerification, IdentityVerifier,
    MAX_PROVIDER_RESPONSE_BYTES, enterprise_http_client, https_callback,
};
use crate::{
    domain::{ApiError, BusinessCode},
    outbound_http::{
        CallOptions, Client as OutboundClient, Operation, Retry, Upstream, UpstreamSettings,
    },
};

const UPSTREAM: &str = "wecom";
const LOGIN_URL: &str = "https://login.work.weixin.qq.com/wwlogin/sso/login";
const API_URL: &str = "https://qyapi.weixin.qq.com/";

/// Authorization for a single internal enterprise application.
#[derive(Debug)]
pub struct WecomIdentityVerifier {
    corp_id: String,
    agent_id: String,
    secret: SecretString,
    callback: Url,
    api_url: Url,
    client: Client,
    user_info: OutboundClient,
    user_info_operation: Operation,
    token: Mutex<Option<(SecretString, OffsetDateTime)>>,
}

#[derive(Deserialize)]
struct TokenResponse {
    errcode: i32,
    access_token: Option<String>,
    expires_in: Option<i64>,
}

#[derive(Deserialize)]
struct IdentityResponse {
    errcode: i32,
    #[serde(alias = "UserId")]
    userid: Option<String>,
}

impl WecomIdentityVerifier {
    /// Builds a configured verifier for the application's HTTPS callback.
    #[must_use]
    pub fn new(
        corp_id: String,
        agent_id: String,
        secret: SecretString,
        callback_url: &str,
    ) -> Option<Self> {
        let callback = https_callback(callback_url)?;
        if corp_id.is_empty()
            || !corp_id
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'-'))
            || !agent_id.parse::<u32>().is_ok_and(|id| id > 0)
            || secret.expose_secret().trim().is_empty()
        {
            return None;
        }
        let client = enterprise_http_client()?;
        Some(Self {
            corp_id,
            agent_id,
            secret,
            callback,
            api_url: Url::parse(API_URL).ok()?,
            client,
            user_info: OutboundClient::new([Upstream::new(
                UPSTREAM,
                API_URL,
                user_info_settings(),
            )
            .ok()?])
            .ok()?,
            user_info_operation: Operation::new(
                UPSTREAM,
                "user_info",
                Method::GET,
                &["cgi-bin", "auth", "getuserinfo"],
            )
            .ok()?
            // The authorization code is single-use, even on transport failures.
            .retry(Retry::Never)
            .allow_mislabeled_json_at(StatusCode::OK),
            token: Mutex::new(None),
        })
    }

    fn subject_for_user_id(&self, user_id: &str) -> Option<String> {
        let subject = format!("wecom:{}:{user_id}", self.corp_id);
        if user_id.trim().is_empty()
            || subject.chars().count() > 255
            || user_id.chars().any(char::is_control)
        {
            return None;
        }
        Some(subject)
    }

    async fn access_token(&self, now: OffsetDateTime) -> Result<SecretString, ApiError> {
        let mut cache = self.token.lock().await;
        if let Some((token, expires)) = &*cache
            && now < *expires
        {
            return Ok(token.clone());
        }
        let mut url = self
            .api_url
            .join("cgi-bin/gettoken")
            .map_err(|_| unavailable())?;
        url.query_pairs_mut()
            .append_pair("corpid", &self.corp_id)
            .append_pair("corpsecret", self.secret.expose_secret());
        let response: TokenResponse = self.get(url).await?;
        if response.errcode != 0 {
            return Err(unavailable());
        }
        let token = SecretString::from(
            response
                .access_token
                .filter(|value| !value.is_empty())
                .ok_or_else(unavailable)?,
        );
        let expires_in = response
            .expires_in
            .filter(|seconds| *seconds > 0)
            .ok_or_else(unavailable)?;
        // Let calls near expiry refresh early. Bound the provider-controlled
        // lifetime to limit clock arithmetic and stale credentials.
        let usable_seconds = expires_in.clamp(1, 7200).saturating_sub(60);
        *cache = Some((token.clone(), now + time::Duration::seconds(usable_seconds)));
        Ok(token)
    }

    async fn get<T: serde::de::DeserializeOwned>(&self, url: Url) -> Result<T, ApiError> {
        // The URLs include a secret, access token, or code. Keep transport and
        // parsing diagnostics containing these values out of application errors.
        let response = self
            .client
            .get(url)
            .send()
            .await
            .map_err(|_| unavailable())?;
        if response.status() != StatusCode::OK {
            return Err(unavailable());
        }
        response.json().await.map_err(|_| unavailable())
    }

    async fn exchange(
        &self,
        code: &str,
        now: OffsetDateTime,
    ) -> Result<Option<EnterpriseIdentity>, ApiError> {
        if code.trim().is_empty() || code.len() > 512 {
            return Ok(None);
        }
        let token = self.access_token(now).await?;
        let response: IdentityResponse = self
            .user_info
            .send_json::<(), _>(
                &self.user_info_operation,
                None,
                CallOptions {
                    query: &[("access_token", token.expose_secret()), ("code", code)],
                    ..CallOptions::default()
                },
            )
            .await
            .map_err(|_| unavailable())?;
        match response.errcode {
            0 => {}
            40029 | 42003 => return Ok(None),
            40014 | 42001 => {
                // The provider may revoke a token earlier than its stated TTL.
                let mut cache = self.token.lock().await;
                if cache
                    .as_ref()
                    .is_some_and(|(cached, _)| cached.expose_secret() == token.expose_secret())
                {
                    *cache = None;
                }
                return Err(unavailable());
            }
            _ => return Err(unavailable()),
        }
        let Some(user_id) = response.userid else {
            return Ok(None);
        };
        let Some(subject) = self.subject_for_user_id(&user_id) else {
            return Ok(None);
        };
        Ok(Some(EnterpriseIdentity {
            subject,
            // Avoid requesting sensitive directory attributes for login.
            display_name: user_id,
        }))
    }
}

impl IdentityVerifier for WecomIdentityVerifier {
    fn supports(&self, provider: EnterpriseProvider) -> bool {
        provider == EnterpriseProvider::Wecom
    }

    fn authorize_url(
        &self,
        provider: EnterpriseProvider,
        state: &str,
        _browser_nonce: &str,
    ) -> Option<String> {
        if !self.supports(provider) {
            return None;
        }
        let mut url = Url::parse(LOGIN_URL).ok()?;
        url.query_pairs_mut()
            .append_pair("login_type", "CorpApp")
            .append_pair("appid", &self.corp_id)
            .append_pair("agentid", &self.agent_id)
            .append_pair("redirect_uri", self.callback.as_str())
            .append_pair("state", state);
        Some(url.into())
    }

    fn bootstrap_subject(&self, provider: EnterpriseProvider, user_id: &str) -> Option<String> {
        if !self.supports(provider) {
            return None;
        }
        self.subject_for_user_id(user_id)
    }

    fn verify<'a>(
        &'a self,
        code: &'a str,
        _browser_nonce: &'a str,
        now: OffsetDateTime,
    ) -> IdentityVerification<'a> {
        Box::pin(self.exchange(code, now))
    }
}

fn user_info_settings() -> UpstreamSettings {
    UpstreamSettings::default()
        .with_body_limits(MAX_PROVIDER_RESPONSE_BYTES, MAX_PROVIDER_RESPONSE_BYTES)
        .with_total_timeout_ms(8_000)
}

fn unavailable() -> ApiError {
    ApiError::new(BusinessCode::ServiceUnavailable)
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used, reason = "test assertions")]

    use std::{sync::Arc, time::Duration};

    use tokio::{
        io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
        net::{TcpListener, TcpStream},
        time::timeout,
    };
    use tracing::instrument::WithSubscriber as _;

    use super::*;
    use crate::{
        modules::identity::service as auth,
        proto::admin::v1::LoginPurpose,
        service::{AppConfig, AppState, FixedClock},
    };

    async fn assert_request(socket: &mut TcpStream, expected: &str) {
        let mut reader = BufReader::new(socket);
        let mut line = String::new();
        reader.read_line(&mut line).await.unwrap();
        // Volo sends absolute-form targets, reqwest sends origin-form.
        let origin = format!("http://{}", reader.get_ref().local_addr().unwrap());
        let target = line
            .strip_prefix("GET ")
            .and_then(|v| v.strip_suffix(" HTTP/1.1\r\n"))
            .unwrap();
        assert_eq!(target.strip_prefix(&origin).unwrap_or(target), expected);
        let mut accepts_json = false;
        loop {
            line.clear();
            let count = reader.read_line(&mut line).await.unwrap();
            assert_ne!(count, 0, "incomplete HTTP headers");
            if line == "\r\n" {
                break;
            }
            accepts_json |= line.trim().eq_ignore_ascii_case("accept: application/json");
        }
        if expected.starts_with("/cgi-bin/auth/getuserinfo?") {
            assert!(accepts_json, "user info must negotiate JSON");
        }
    }

    fn fixture_verifier(address: std::net::SocketAddr) -> WecomIdentityVerifier {
        let mut verifier = WecomIdentityVerifier::new(
            "corp-test".into(),
            "1000004".into(),
            SecretString::from("test-secret"),
            "https://wearbase.example.test/login/callback",
        )
        .unwrap();
        verifier.user_info =
            OutboundClient::new([
                Upstream::fixture(UPSTREAM, address, user_info_settings()).unwrap()
            ])
            .unwrap();
        verifier.api_url = Url::parse(&format!("http://{address}/")).unwrap();

        verifier
    }

    #[tokio::test]
    async fn test_should_never_replay_user_info_codes_or_log_secrets() -> anyhow::Result<()> {
        for failure in [
            "429 Too Many Requests",
            "503 Service Unavailable",
            "disconnect",
            "timeout",
            "200 OK",
            "201 Created",
        ] {
            let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
            let verifier = fixture_verifier(listener.local_addr().unwrap());
            let now = OffsetDateTime::UNIX_EPOCH;
            *verifier.token.lock().await = Some((
                SecretString::from("private-test-token"),
                now + time::Duration::hours(1),
            ));
            let capture = crate::outbound_http::tests::Capture::default();
            let request = verifier
                .exchange("code+/&value", now)
                .with_subscriber(capture.subscriber());
            let mut received = false;
            let server = async {
                let (mut socket, _) = listener.accept().await.unwrap();
                assert_request(
                    &mut socket,
                    "/cgi-bin/auth/getuserinfo?access_token=private-test-token&code=code%2B%2F%\
                     26value",
                )
                .await;
                received = true;
                match failure {
                    "disconnect" => socket.shutdown().await.unwrap(),
                    "timeout" => {}
                    _ => {
                        let body = if failure == "200 OK" {
                            "invalid-private-json"
                        } else {
                            r#"{"errcode":0,"UserId":"private-test-member"}"#
                        };
                        let response = format!(
                            "HTTP/1.1 {failure}\r\nContent-Type: application/json\r\nConnection: \
                             close\r\nContent-Length: {}\r\n\r\n{body}",
                            body.len()
                        );
                        socket.write_all(response.as_bytes()).await.unwrap();
                    }
                }
                // Hold the original socket until the call finishes, including on timeout.
                // With connection reuse disabled, another send must open a new socket.
                let _second = listener.accept().await.unwrap();
            };
            let error = timeout(Duration::from_secs(6), async {
                tokio::select! {
                    () = server => None,
                    result = request => Some(result.unwrap_err()),
                }
            })
            .await
            .unwrap()
            .ok_or_else(|| anyhow::anyhow!("a single-use authorization code was replayed"))?;
            assert!(
                received,
                "no user info request reached the {failure} fixture"
            );
            assert_eq!(error.code(), BusinessCode::ServiceUnavailable);
            let log = capture.logs();
            assert_eq!(log.matches("outbound HTTP attempt").count(), 1);
            for marker in [
                "access_token",
                "private-test-token",
                "code%2B",
                "code+/",
                "private-test-member",
                "invalid-private-json",
            ] {
                assert!(!log.contains(marker) && !format!("{error:?}").contains(marker));
            }
        }
        Ok(())
    }

    async fn serve_identity_responses(listener: TcpListener) {
        for (expected, response) in [
            (
                "/cgi-bin/gettoken?corpid=corp-test&corpsecret=test-secret",
                r#"{"errcode":0,"access_token":"test-token","expires_in":7200}"#,
            ),
            (
                "/cgi-bin/auth/getuserinfo?access_token=test-token&code=member",
                r#"{"errcode":0,"userid":"test-user"}"#,
            ),
            (
                "/cgi-bin/auth/getuserinfo?access_token=test-token&code=external",
                r#"{"errcode":0,"external_userid":"external-id"}"#,
            ),
            (
                "/cgi-bin/auth/getuserinfo?access_token=test-token&code=invalid",
                r#"{"errcode":40029}"#,
            ),
            (
                "/cgi-bin/auth/getuserinfo?access_token=test-token&code=expired",
                r#"{"errcode":42003}"#,
            ),
            (
                "/cgi-bin/auth/getuserinfo?access_token=test-token&code=revoked",
                r#"{"errcode":42001}"#,
            ),
        ] {
            let (mut socket, _) = listener.accept().await.unwrap();
            assert_request(&mut socket, expected).await;
            socket
                .write_all(
                    format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: \
                         {}\r\nConnection: close\r\n\r\n{response}",
                        response.len()
                    )
                    .as_bytes(),
                )
                .await
                .unwrap();
        }
    }

    #[tokio::test]
    async fn exchanges_codes_for_internal_members_and_reuses_the_application_token() {
        let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let verifier = fixture_verifier(listener.local_addr().unwrap());
        let server = tokio::spawn(serve_identity_responses(listener));
        let now = OffsetDateTime::UNIX_EPOCH;
        let verifier = Arc::new(verifier);
        let app = AppState::new(
            AppConfig {
                enterprise: Some(EnterpriseProvider::Wecom),
                test_identities: false,
                ..AppConfig::default()
            },
            verifier.clone(),
            Arc::new(FixedClock::new(now)),
        );
        let login = auth::start_login(&app, LoginPurpose::Apply, now)
            .await
            .unwrap();
        let capture = crate::outbound_http::tests::Capture::default();
        let member = auth::complete_enterprise_login(
            &app,
            &login.view.state,
            &login.browser_nonce,
            "member",
            now,
        )
        .with_subscriber(capture.subscriber())
        .await
        .unwrap();
        assert_eq!(member.display_name, "test-user");
        assert!(member.challenge.is_none());
        assert_eq!(
            app.store
                .consume_proof(&member.application_proof.unwrap(), now)
                .await
                .unwrap()
                .as_deref(),
            Some("wecom:corp-test:test-user")
        );
        let logs = capture.logs();
        assert!(logs.contains("outbound HTTP attempt"));
        for value in [
            "test-token",
            "test-user",
            "test-secret",
            "code=member",
            "access_token",
            "errcode",
        ] {
            assert!(!logs.contains(value));
        }
        let replay = auth::complete_enterprise_login(
            &app,
            &login.view.state,
            &login.browser_nonce,
            "member",
            now,
        )
        .await
        .unwrap_err();
        assert_eq!(replay.code(), BusinessCode::ChallengeExpired);
        for code in ["external", "invalid", "expired"] {
            assert!(verifier.verify(code, "nonce", now).await.unwrap().is_none());
        }
        let revoked = verifier.verify("revoked", "nonce", now).await.unwrap_err();
        assert_eq!(revoked.code(), BusinessCode::ServiceUnavailable);
        assert!(verifier.token.lock().await.is_none());
        timeout(Duration::from_secs(2), server)
            .await
            .unwrap()
            .unwrap();
    }

    #[derive(Deserialize)]
    struct FixtureTokenQuery {
        corpid: String,
        corpsecret: String,
    }

    async fn fixture_app_token(
        axum::extract::Query(query): axum::extract::Query<FixtureTokenQuery>,
    ) -> axum::Json<serde_json::Value> {
        assert_eq!(query.corpid, "test-corp");
        assert_eq!(query.corpsecret, "test-secret-no-network");
        axum::Json(
            serde_json::json!({"errcode":0,"access_token":"wecom-fixture-token","expires_in":7200}),
        )
    }

    #[derive(Deserialize)]
    struct FixtureUserQuery {
        access_token: String,
        code: String,
    }

    async fn fixture_user(
        axum::extract::State(codes): axum::extract::State<
            Arc<Mutex<std::collections::HashSet<String>>>,
        >,
        axum::extract::Query(query): axum::extract::Query<FixtureUserQuery>,
    ) -> axum::Json<serde_json::Value> {
        use serde_json::json;
        assert_eq!(query.access_token, "wecom-fixture-token");
        let (actor, _) = query.code.split_once('_').unwrap_or_default();
        let response = match actor {
            "first-admin" | "employee" if codes.lock().await.insert(query.code.clone()) => {
                json!({"errcode":0,"userid":actor})
            }
            "external" => json!({"errcode":0,"external_userid":"first-admin"}),
            _ => json!({"errcode":40029}),
        };
        axum::Json(response)
    }

    #[tokio::test]
    #[ignore = "requires an isolated PostgreSQL harness database bootstrapped for WeCom and Redis"]
    async fn test_should_replay_wecom_admission_and_sessions_over_http_and_pb() -> anyhow::Result<()>
    {
        use super::super::acceptance::{self, ORIGIN};
        let provider = EnterpriseProvider::Wecom;
        let storage = acceptance::Storage::load(provider)?;
        let listener = TcpListener::bind(("127.0.0.1", 0)).await?;
        let url = Url::parse(&format!("http://{}/", listener.local_addr()?))?;
        let router = axum::Router::new()
            .route("/cgi-bin/gettoken", axum::routing::get(fixture_app_token))
            .route(
                "/cgi-bin/auth/getuserinfo",
                axum::routing::get(fixture_user),
            )
            .with_state(Arc::new(Mutex::new(std::collections::HashSet::new())));
        let address = listener.local_addr()?;
        let fixture = tokio::spawn(async move {
            assert!(axum::serve(listener, router).await.is_ok());
        });
        let mut verifier = WecomIdentityVerifier::new(
            "test-corp".to_owned(),
            "1000004".to_owned(),
            SecretString::from("test-secret-no-network"),
            &format!("{ORIGIN}/login/callback"),
        )
        .ok_or_else(|| anyhow::anyhow!("invalid fixture configuration"))?;
        verifier.api_url = url;
        verifier.user_info =
            OutboundClient::new([Upstream::fixture(UPSTREAM, address, user_info_settings())?])?;
        let result = acceptance::run_admission(
            &storage,
            provider,
            verifier,
            "wecom:test-corp:first-admin",
            &["external_login", "feishu_login", "dingtalk_login"],
        )
        .await;
        fixture.abort();
        result
    }
}

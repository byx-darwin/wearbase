//! Enterprise identity verification.
//!
//! Each deployment enables one provider. The deterministic fixture keeps the
//! acceptance scenarios runnable without a live enterprise sandbox.

use std::{fmt, future::Future, pin::Pin};

use reqwest::Response;
use serde::de::DeserializeOwned;
use time::OffsetDateTime;

use crate::domain::{ApiError, BusinessCode};

#[cfg(test)]
mod acceptance;
mod dingtalk;
mod feishu;
mod wecom;

pub use dingtalk::DingtalkIdentityVerifier;
pub use feishu::FeishuIdentityVerifier;
pub use wecom::WecomIdentityVerifier;

/// The resolved identity of an authenticated enterprise user.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EnterpriseIdentity {
    /// Stable tenant-scoped subject identifier from the provider.
    pub subject: String,
    /// Human-readable display name.
    pub display_name: String,
}

/// The configured single enterprise channel.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EnterpriseProvider {
    /// Feishu (Lark) OAuth.
    Feishu,
    /// `DingTalk` OAuth.
    Dingtalk,
    /// `WeCom` (企业微信) OAuth.
    Wecom,
}

impl EnterpriseProvider {
    /// The canonical wire name.
    #[must_use]
    pub fn name(self) -> &'static str {
        match self {
            Self::Feishu => "FEISHU",
            Self::Dingtalk => "DINGTALK",
            Self::Wecom => "WECOM",
        }
    }
}

impl fmt::Display for EnterpriseProvider {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.name())
    }
}

/// An in-flight provider exchange.
pub type IdentityVerification<'a> =
    Pin<Box<dyn Future<Output = Result<Option<EnterpriseIdentity>, ApiError>> + Send + 'a>>;

/// Starts enterprise authorization and exchanges callback codes for verified identities.
pub trait IdentityVerifier: Send + Sync + fmt::Debug {
    /// Reports whether this verifier serves the configured channel.
    fn supports(&self, _provider: EnterpriseProvider) -> bool {
        false
    }

    /// Builds the authorization URL for the browser.
    fn authorize_url(
        &self,
        _provider: EnterpriseProvider,
        _state: &str,
        _browser_nonce: &str,
    ) -> Option<String> {
        None
    }

    /// Builds the tenant-scoped subject for an internal user ID supplied by the
    /// server operator. Only a configured real verifier supports bootstrap.
    fn bootstrap_subject(&self, _provider: EnterpriseProvider, _user_id: &str) -> Option<String> {
        None
    }

    /// Resolves the identity for a callback code from the validated browser transaction.
    fn verify<'a>(
        &'a self,
        code: &'a str,
        browser_nonce: &'a str,
        now: OffsetDateTime,
    ) -> IdentityVerification<'a>;
}

fn https_callback(value: &str) -> Option<reqwest::Url> {
    let url = reqwest::Url::parse(value).ok()?;
    (url.scheme() == "https"
        && url.host_str().is_some()
        && url.path() == "/login/callback"
        && url.username().is_empty()
        && url.password().is_none()
        && url.query().is_none()
        && url.fragment().is_none())
    .then_some(url)
}

fn enterprise_http_client() -> Option<reqwest::Client> {
    #[allow(deprecated, reason = "use the same Rustls provider as the SQL client")]
    let _ = rustls::crypto::ring::default_provider().install_default();
    reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(std::time::Duration::from_secs(8))
        .build()
        .ok()
}

fn ascii_identifier(value: &str, max_bytes: usize) -> bool {
    !value.is_empty()
        && value.len() <= max_bytes
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
}

const MAX_PROVIDER_RESPONSE_BYTES: usize = 16 * 1024;

async fn read_provider_json<T: DeserializeOwned>(mut response: Response) -> Result<T, ApiError> {
    let mut body = Vec::new();
    let unavailable = || ApiError::new(BusinessCode::ServiceUnavailable);
    while let Some(chunk) = response.chunk().await.map_err(|_| unavailable())? {
        if chunk.len() > MAX_PROVIDER_RESPONSE_BYTES - body.len() {
            return Err(unavailable());
        }
        body.extend_from_slice(&chunk);
    }
    serde_json::from_slice(&body).map_err(|_| unavailable())
}

/// Deterministic fixture verifier for local development and CI.
///
/// Maps the fixture code `fixture-code` to the test identity "测试 A" with
/// subject `uA`, `reviewer-code` to the seeded reviewer `admin_reviewer`, and
/// `admin-code` to the seeded administrator `admin`.
#[derive(Debug, Clone)]
pub struct MockEnterpriseProvider;

impl IdentityVerifier for MockEnterpriseProvider {
    fn supports(&self, _provider: EnterpriseProvider) -> bool {
        true
    }

    fn authorize_url(
        &self,
        _provider: EnterpriseProvider,
        state: &str,
        _browser_nonce: &str,
    ) -> Option<String> {
        Some(format!("https://id.example.test/auth?state={state}"))
    }

    fn verify<'a>(
        &'a self,
        code: &'a str,
        _browser_nonce: &'a str,
        _now: OffsetDateTime,
    ) -> IdentityVerification<'a> {
        Box::pin(async move {
            Ok(match code {
                "fixture-code" => Some(EnterpriseIdentity {
                    subject: "uA".to_owned(),
                    display_name: "测试 A".to_owned(),
                }),
                "reviewer-code" => Some(EnterpriseIdentity {
                    subject: "admin_reviewer".to_owned(),
                    display_name: "审批人".to_owned(),
                }),
                "admin-code" => Some(EnterpriseIdentity {
                    subject: "admin".to_owned(),
                    display_name: "管理员".to_owned(),
                }),
                _ => None,
            })
        })
    }
}

/// A fail-closed verifier used when authentication is not configured.
#[derive(Debug, Clone)]
pub struct NoopIdentityVerifier;

impl IdentityVerifier for NoopIdentityVerifier {
    fn verify<'a>(
        &'a self,
        _code: &'a str,
        _browser_nonce: &'a str,
        _now: OffsetDateTime,
    ) -> IdentityVerification<'a> {
        Box::pin(async { Ok(None) })
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::expect_used, clippy::unwrap_used, reason = "test assertions")]

    use secrecy::SecretString;

    use super::*;

    #[test]
    fn wecom_authorization_binds_the_web_application_and_callback() {
        let verifier = WecomIdentityVerifier::new(
            "corp-test".into(),
            "1000004".into(),
            SecretString::from("test-secret"),
            "https://wearbase.example.test/login/callback",
        )
        .expect("valid WeCom configuration");
        let url = verifier
            .authorize_url(EnterpriseProvider::Wecom, "a+b&c", "nonce")
            .unwrap();
        assert!(url.starts_with("https://login.work.weixin.qq.com/wwlogin/sso/login?"));
        assert!(url.contains("login_type=CorpApp"));
        assert!(url.contains("appid=corp-test"));
        assert!(url.contains("agentid=1000004"));
        assert!(
            url.contains("redirect_uri=https%3A%2F%2Fwearbase.example.test%2Flogin%2Fcallback")
        );
        assert!(url.contains("state=a%2Bb%26c"));
        assert!(!url.contains("test-secret"));
    }
}

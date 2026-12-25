use data_encoding::BASE64URL_NOPAD;
use http::{HeaderValue, Method};
use reqwest::{Client, StatusCode, Url};
use rustls::{SupportedCipherSuite, crypto::ring::cipher_suite::TLS13_AES_128_GCM_SHA256};
use secrecy::{ExposeSecret, SecretString};
use serde::{Deserialize, Serialize};
use time::OffsetDateTime;

use super::{
    EnterpriseIdentity, EnterpriseProvider, IdentityVerification, IdentityVerifier,
    MAX_PROVIDER_RESPONSE_BYTES, ascii_identifier, enterprise_http_client, https_callback,
    read_provider_json,
};
use crate::{
    domain::{ApiError, BusinessCode},
    outbound_http::{
        CallOptions, Client as OutboundClient, Operation, Retry, Upstream, UpstreamSettings,
    },
};

const LOGIN_URL: &str = "https://accounts.feishu.cn/open-apis/authen/v1/authorize";
const API_URL: &str = "https://open.feishu.cn/";
const UPSTREAM: &str = "feishu";
const USER_ID_SCOPE: &str = "contact:user.employee_id:readonly";

/// Authorization for one Feishu custom application and enterprise tenant.
#[derive(Debug)]
pub struct FeishuIdentityVerifier {
    tenant_key: String,
    app_id: String,
    app_secret: SecretString,
    callback: Url,
    api_url: Url,
    client: Client,
    profile_client: OutboundClient,
    profile_operation: Operation,
}

#[derive(Serialize)]
struct TokenRequest<'a> {
    grant_type: &'static str,
    client_id: &'a str,
    client_secret: &'a str,
    redirect_uri: &'a str,
    code: &'a str,
    code_verifier: &'a str,
}

#[derive(Deserialize)]
struct TokenResponse {
    code: i32,
    access_token: Option<String>,
}

#[derive(Deserialize)]
struct ProfileResponse {
    code: i32,
    data: Option<Profile>,
}

#[derive(Deserialize)]
struct Profile {
    tenant_key: Option<String>,
    user_id: Option<String>,
    name: Option<String>,
}

impl FeishuIdentityVerifier {
    /// Builds a verifier with a tenant restriction and an HTTPS callback.
    #[must_use]
    pub fn new(
        tenant_key: String,
        app_id: String,
        app_secret: SecretString,
        callback_url: &str,
    ) -> Option<Self> {
        let secret = app_secret.expose_secret();
        if !ascii_identifier(&tenant_key, 128)
            || !app_id
                .strip_prefix("cli_")
                .is_some_and(|id| ascii_identifier(id, 124))
            || secret.is_empty()
            || secret.len() > 512
            || secret.chars().any(|c| c.is_control() || c.is_whitespace())
        {
            return None;
        }
        Some(Self {
            tenant_key,
            app_id,
            app_secret,
            callback: https_callback(callback_url)?,
            api_url: Url::parse(API_URL).ok()?,
            client: enterprise_http_client()?,
            profile_client: OutboundClient::new([Upstream::new(
                UPSTREAM,
                API_URL,
                profile_settings(),
            )
            .ok()?])
            .ok()?,
            profile_operation: Operation::new(
                UPSTREAM,
                "user_info",
                Method::GET,
                &["open-apis", "authen", "v1", "user_info"],
            )
            .ok()?
            .retry(Retry::ReadOnly)
            .allow_mislabeled_json_at(StatusCode::OK),
        })
    }

    fn subject_for_user_id(&self, user_id: &str) -> Option<String> {
        if user_id.is_empty()
            || user_id.chars().count() > 64
            || user_id.chars().any(|c| c.is_whitespace() || c.is_control())
        {
            return None;
        }
        let id = if ascii_identifier(user_id, 64) {
            user_id.to_owned()
        } else {
            // Feishu allows custom IDs. Keep the persisted component bounded
            // and reserve a prefix that cannot occur in a plain identifier.
            let hash = sha256()?.hash(user_id.as_bytes());
            format!("~{}", BASE64URL_NOPAD.encode(hash.as_ref()))
        };
        Some(format!("feishu:{}:{id}", self.tenant_key))
    }

    async fn redeem_code(
        &self,
        code: &str,
        verifier: &SecretString,
    ) -> Result<Option<SecretString>, ApiError> {
        let url = self
            .api_url
            .join("open-apis/authen/v2/oauth/token")
            .map_err(|_| unavailable())?;
        let response = self
            .client
            .post(url)
            .json(&TokenRequest {
                grant_type: "authorization_code",
                client_id: &self.app_id,
                client_secret: self.app_secret.expose_secret(),
                redirect_uri: self.callback.as_str(),
                code,
                code_verifier: verifier.expose_secret(),
            })
            .send()
            .await
            .map_err(|_| unavailable())?;
        let status = response.status();
        if !matches!(status, StatusCode::OK | StatusCode::BAD_REQUEST) {
            return Err(unavailable());
        }
        let token: TokenResponse = read_provider_json(response).await?;
        match token.code {
            0 if status == StatusCode::OK => token
                .access_token
                .filter(|value| {
                    !value.is_empty()
                        && value.len() <= 4096
                        && !value.chars().any(|c| c.is_whitespace() || c.is_control())
                })
                .map(|value| Some(SecretString::from(value)))
                .ok_or_else(unavailable),
            20003 | 20004 | 20008 | 20009 | 20010 | 20024 | 20049 | 20065 | 20066 | 20071 => {
                Ok(None)
            }
            _ => Err(unavailable()),
        }
    }

    async fn resolve_profile(&self, token: &SecretString) -> Result<Option<Profile>, ApiError> {
        let mut authorization = HeaderValue::from_str(&format!("Bearer {}", token.expose_secret()))
            .map_err(|_| unavailable())?;
        authorization.set_sensitive(true);
        let profile: ProfileResponse = self
            .profile_client
            .send_json::<(), _>(
                &self.profile_operation,
                None,
                CallOptions {
                    authorization: Some(&authorization),
                    ..CallOptions::default()
                },
            )
            .await
            .map_err(|_| unavailable())?;
        match profile.code {
            0 => profile.data.map(Some).ok_or_else(unavailable),
            20005 | 20008 | 20021 | 20022 | 20023 => Ok(None),
            _ => Err(unavailable()),
        }
    }

    async fn exchange(
        &self,
        code: &str,
        browser_nonce: &str,
    ) -> Result<Option<EnterpriseIdentity>, ApiError> {
        if !ascii_identifier(code, 512) {
            return Ok(None);
        }
        let Some(verifier) = pkce_verifier(browser_nonce) else {
            return Ok(None);
        };
        let Some(token) = self.redeem_code(code, &verifier).await? else {
            return Ok(None);
        };
        let Some(profile) = self.resolve_profile(&token).await? else {
            return Ok(None);
        };
        if profile.tenant_key.as_deref() != Some(self.tenant_key.as_str()) {
            return Ok(None);
        }
        let Some(user_id) = profile.user_id else {
            return Ok(None);
        };
        let Some(subject) = self.subject_for_user_id(&user_id) else {
            return Ok(None);
        };
        let display_name = profile
            .name
            .filter(|name| {
                !name.trim().is_empty() && name.len() <= 100 && !name.chars().any(char::is_control)
            })
            .unwrap_or(user_id);
        Ok(Some(EnterpriseIdentity {
            subject,
            display_name,
        }))
    }
}

impl IdentityVerifier for FeishuIdentityVerifier {
    fn supports(&self, provider: EnterpriseProvider) -> bool {
        provider == EnterpriseProvider::Feishu
    }

    fn authorize_url(
        &self,
        provider: EnterpriseProvider,
        state: &str,
        browser_nonce: &str,
    ) -> Option<String> {
        if !self.supports(provider) {
            return None;
        }
        let verifier = pkce_verifier(browser_nonce)?;
        let challenge = sha256()?.hash(verifier.expose_secret().as_bytes());
        let mut url = Url::parse(LOGIN_URL).ok()?;
        url.query_pairs_mut()
            .append_pair("client_id", &self.app_id)
            .append_pair("response_type", "code")
            .append_pair("redirect_uri", self.callback.as_str())
            .append_pair("scope", USER_ID_SCOPE)
            .append_pair("target_tenant", &self.tenant_key)
            .append_pair("code_challenge_method", "S256")
            .append_pair(
                "code_challenge",
                &BASE64URL_NOPAD.encode(challenge.as_ref()),
            )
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
        browser_nonce: &'a str,
        _now: OffsetDateTime,
    ) -> IdentityVerification<'a> {
        Box::pin(self.exchange(code, browser_nonce))
    }
}

fn pkce_verifier(browser_nonce: &str) -> Option<SecretString> {
    if browser_nonce.len() != 64 || !browser_nonce.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return None;
    }
    // Bind the exchange to the one-time browser transaction without sending
    // the login cookie itself to Feishu or storing another short-lived secret.
    let mut hash = sha256()?.start();
    hash.update(b"wearbase:feishu:pkce:v1\0");
    hash.update(browser_nonce.as_bytes());
    Some(SecretString::from(
        BASE64URL_NOPAD.encode(hash.finish().as_ref()),
    ))
}

fn sha256() -> Option<&'static dyn rustls::crypto::hash::Hash> {
    let SupportedCipherSuite::Tls13(suite) = TLS13_AES_128_GCM_SHA256 else {
        return None;
    };
    Some(suite.common.hash_provider)
}

fn profile_settings() -> UpstreamSettings {
    UpstreamSettings::default()
        .with_body_limits(MAX_PROVIDER_RESPONSE_BYTES, MAX_PROVIDER_RESPONSE_BYTES)
        .with_total_timeout_ms(8_000)
}

fn unavailable() -> ApiError {
    ApiError::new(BusinessCode::ServiceUnavailable)
}

#[cfg(test)]
mod tests;

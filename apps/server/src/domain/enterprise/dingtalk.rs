use std::sync::Arc;

use reqwest::{Client, RequestBuilder, Response, StatusCode, Url, header::HeaderValue};
use secrecy::{ExposeSecret, SecretString};
use serde::{Deserialize, de::DeserializeOwned};
use serde_json::json;
use time::{Duration, OffsetDateTime};
use tokio::sync::Mutex;

use super::{
    EnterpriseIdentity, EnterpriseProvider, IdentityVerification, IdentityVerifier,
    enterprise_http_client, https_callback,
};
use crate::domain::{ApiError, BusinessCode};

const LOGIN_URL: &str = "https://login.dingtalk.com/oauth2/auth";
const API_URL: &str = "https://api.dingtalk.com/";
const DIRECTORY_URL: &str = "https://oapi.dingtalk.com/";
const MAX_RESPONSE_BYTES: usize = 16 * 1024;

/// Authorization through a single internal `DingTalk` application and organization.
#[derive(Debug)]
pub struct DingtalkIdentityVerifier {
    corp_id: String,
    client_id: String,
    secret: SecretString,
    callback: Url,
    api_url: Url,
    directory_url: Url,
    client: Client,
    application_token: Mutex<Option<(Arc<SecretString>, OffsetDateTime)>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct UserToken {
    access_token: String,
    corp_id: Option<String>,
}

#[derive(Deserialize)]
struct ApplicationToken {
    access_token: String,
    expires_in: i64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct UserProfile {
    union_id: String,
    nick: Option<String>,
}

#[derive(Deserialize)]
#[serde(untagged)]
enum StatusField {
    Number(i32),
    Text(String),
}

impl StatusField {
    fn value(&self) -> Option<i32> {
        match self {
            Self::Number(value) => Some(*value),
            Self::Text(value) => value.parse().ok(),
        }
    }
}

#[derive(Deserialize)]
struct DirectoryResponse {
    errcode: StatusField,
    result: Option<DirectoryMember>,
}

#[derive(Deserialize)]
struct DirectoryMember {
    userid: String,
    contact_type: StatusField,
}

impl DingtalkIdentityVerifier {
    /// Builds a verifier for an internal application with an HTTPS callback.
    #[must_use]
    pub fn new(
        corp_id: String,
        client_id: String,
        secret: SecretString,
        callback_url: &str,
    ) -> Option<Self> {
        if !identifier(&corp_id, 128)
            || !identifier(&client_id, 128)
            || !nonempty_value(secret.expose_secret(), 512)
        {
            return None;
        }
        Some(Self {
            corp_id,
            client_id,
            secret,
            callback: https_callback(callback_url)?,
            api_url: Url::parse(API_URL).ok()?,
            directory_url: Url::parse(DIRECTORY_URL).ok()?,
            client: enterprise_http_client()?,
            application_token: Mutex::new(None),
        })
    }

    fn subject_for_user_id(&self, user_id: &str) -> Option<String> {
        let subject = format!("dingtalk:{}:{user_id}", self.corp_id);
        (nonempty_value(user_id, 255) && subject.len() <= 255).then_some(subject)
    }

    async fn app_token(&self, now: OffsetDateTime) -> Result<Arc<SecretString>, ApiError> {
        let mut cached = self.application_token.lock().await;
        if let Some((token, expires)) = &*cached
            && now < *expires
        {
            return Ok(Arc::clone(token));
        }
        let url = self
            .api_url
            .join(&format!("v1.0/oauth2/{}/token", self.corp_id))
            .map_err(|_| unavailable())?;
        let response: ApplicationToken = read_json(
            send(self.client.post(url).json(&json!({
                "client_id": self.client_id,
                "client_secret": self.secret.expose_secret(),
                "grant_type": "client_credentials",
            })))
            .await?,
        )
        .await?;
        if !nonempty_value(&response.access_token, 4096) || response.expires_in <= 0 {
            return Err(unavailable());
        }
        let token = Arc::new(SecretString::from(response.access_token));
        let expires = now + Duration::seconds(response.expires_in.min(7200).saturating_sub(60));
        *cached = Some((Arc::clone(&token), expires));
        Ok(token)
    }

    async fn verified_profile(&self, code: &str) -> Result<Option<UserProfile>, ApiError> {
        let url = self
            .api_url
            .join("v1.0/oauth2/userAccessToken")
            .map_err(|_| unavailable())?;
        let response = send(self.client.post(url).json(&json!({
            "clientId": self.client_id,
            "clientSecret": self.secret.expose_secret(),
            "code": code,
            "grantType": "authorization_code",
        })))
        .await?;
        if matches!(
            response.status(),
            StatusCode::BAD_REQUEST | StatusCode::UNAUTHORIZED
        ) {
            return Ok(None);
        }
        let token: UserToken = read_json(response).await?;
        if token.corp_id.as_deref() != Some(&self.corp_id) {
            return Ok(None);
        }
        if !nonempty_value(&token.access_token, 4096) {
            return Err(unavailable());
        }
        let url = self
            .api_url
            .join("v1.0/contact/users/me")
            .map_err(|_| unavailable())?;
        let mut access_token =
            HeaderValue::from_str(&token.access_token).map_err(|_| unavailable())?;
        access_token.set_sensitive(true);
        let response = send(
            self.client
                .get(url)
                .header("x-acs-dingtalk-access-token", access_token),
        )
        .await?;
        if response.status() == StatusCode::NOT_FOUND {
            return Ok(None);
        }
        let profile: UserProfile = read_json(response).await?;
        Ok(nonempty_value(&profile.union_id, 255).then_some(profile))
    }

    async fn internal_member(
        &self,
        union_id: &str,
        now: OffsetDateTime,
    ) -> Result<Option<DirectoryMember>, ApiError> {
        let token = self.app_token(now).await?;
        let mut url = self
            .directory_url
            .join("topapi/user/getbyunionid")
            .map_err(|_| unavailable())?;
        // This HTTPS directory endpoint requires the token as a query parameter.
        // Keep the URL internal to the request; send() strips transport errors.
        url.query_pairs_mut()
            .append_pair("access_token", token.expose_secret());
        let response: DirectoryResponse =
            read_json(send(self.client.post(url).json(&json!({ "unionid": union_id }))).await?)
                .await?;
        match response.errcode.value() {
            Some(0) => Ok(response
                .result
                .filter(|member| member.contact_type.value() == Some(0))),
            Some(60121) => Ok(None),
            Some(40014 | 42001) => {
                let mut cached = self.application_token.lock().await;
                if cached
                    .as_ref()
                    .is_some_and(|(value, _)| Arc::ptr_eq(value, &token))
                {
                    *cached = None;
                }
                Err(unavailable())
            }
            _ => Err(unavailable()),
        }
    }

    async fn exchange(
        &self,
        code: &str,
        now: OffsetDateTime,
    ) -> Result<Option<EnterpriseIdentity>, ApiError> {
        if !nonempty_value(code, 512) {
            return Ok(None);
        }
        let Some(profile) = self.verified_profile(code).await? else {
            return Ok(None);
        };
        let Some(member) = self.internal_member(&profile.union_id, now).await? else {
            return Ok(None);
        };
        let Some(subject) = self.subject_for_user_id(&member.userid) else {
            return Ok(None);
        };
        let display_name = profile
            .nick
            .filter(|nick| nonempty_value(nick, 100))
            .unwrap_or(member.userid);
        Ok(Some(EnterpriseIdentity {
            subject,
            display_name,
        }))
    }
}

impl IdentityVerifier for DingtalkIdentityVerifier {
    fn supports(&self, provider: EnterpriseProvider) -> bool {
        provider == EnterpriseProvider::Dingtalk
    }

    fn authorize_url(&self, provider: EnterpriseProvider, state: &str) -> Option<String> {
        if !self.supports(provider) {
            return None;
        }
        let mut url = Url::parse(LOGIN_URL).ok()?;
        url.set_query(Some("scope=openid%20corpid"));
        url.query_pairs_mut()
            .append_pair("client_id", &self.client_id)
            .append_pair("redirect_uri", self.callback.as_str())
            .append_pair("response_type", "code")
            .append_pair("corpId", &self.corp_id)
            .append_pair("prompt", "consent")
            .append_pair("state", state);
        Some(url.into())
    }

    fn bootstrap_subject(&self, provider: EnterpriseProvider, user_id: &str) -> Option<String> {
        if !self.supports(provider) {
            return None;
        }
        self.subject_for_user_id(user_id)
    }

    fn verify<'a>(&'a self, code: &'a str, now: OffsetDateTime) -> IdentityVerification<'a> {
        Box::pin(self.exchange(code, now))
    }
}

fn nonempty_value(value: &str, max_bytes: usize) -> bool {
    !value.trim().is_empty() && value.len() <= max_bytes && !value.chars().any(char::is_control)
}

fn identifier(value: &str, max_bytes: usize) -> bool {
    !value.is_empty()
        && value.len() <= max_bytes
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
}

async fn send(request: RequestBuilder) -> Result<Response, ApiError> {
    // Transport diagnostics can contain the directory request's access token.
    request.send().await.map_err(|_| unavailable())
}

async fn read_json<T: DeserializeOwned>(mut response: Response) -> Result<T, ApiError> {
    if response.status() != StatusCode::OK {
        return Err(unavailable());
    }
    let mut body = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| unavailable())? {
        if chunk.len() > MAX_RESPONSE_BYTES - body.len() {
            return Err(unavailable());
        }
        body.extend_from_slice(&chunk);
    }
    serde_json::from_slice(&body).map_err(|_| unavailable())
}

fn unavailable() -> ApiError {
    ApiError::new(BusinessCode::ServiceUnavailable)
}

#[cfg(test)]
mod tests;

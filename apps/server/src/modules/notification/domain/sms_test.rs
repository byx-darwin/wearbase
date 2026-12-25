//! Keyed, bound and single-use challenges for the local SMS carrier fixture.

use hmac::{Hmac, KeyInit, Mac};
use sha2::Sha256;
use subtle::ConstantTimeEq;
use time::OffsetDateTime;

use super::invalid;
use crate::{
    domain::{ApiError, BusinessCode},
    modules::quota::ratelimit::RateLimitScope,
    proto::admin::v1::{StartSmsSceneTestResponse, VerifySmsSceneTestRequest},
    service::rfc3339,
};

#[derive(Debug, Clone, Copy)]
pub(crate) struct SmsFixtureRevision {
    pub(crate) scene: i64,
    pub(crate) template: i64,
    pub(crate) channel: i64,
}

#[derive(Debug)]
pub(crate) struct SmsTestChallenge {
    pub(crate) id: String,
    pub(crate) scene_id: String,
    pub(crate) target_digest: String,
    pub(crate) session_id: String,
    pub(crate) code_digest: String,
    pub(crate) expires_at: i64,
    pub(crate) resend_at: i64,
    pub(crate) attempts: i32,
    pub(crate) delivered: bool,
}

impl SmsTestChallenge {
    pub(crate) fn response(&self) -> Result<StartSmsSceneTestResponse, ApiError> {
        let format = |value| {
            OffsetDateTime::from_unix_timestamp(value)
                .map(rfc3339)
                .map_err(|_| ApiError::internal())
        };
        Ok(StartSmsSceneTestResponse {
            challenge_id: self.id.clone(),
            expires_at: format(self.expires_at)?,
            resend_at: format(self.resend_at)?,
        })
    }

    pub(crate) fn verify(
        &mut self,
        request: &VerifySmsSceneTestRequest,
        session: &str,
        candidate_digest: &str,
        now: i64,
    ) -> Result<(), ApiError> {
        if self.scene_id != request.scene_id
            || self.session_id != session
            || self.expires_at <= now
            || self.attempts == 0
            || !self.delivered
        {
            return Err(expired());
        }
        if !bool::from(
            self.code_digest
                .as_bytes()
                .ct_eq(candidate_digest.as_bytes()),
        ) {
            self.attempts = self.attempts.saturating_sub(1);
            return if self.attempts == 0 {
                Err(expired())
            } else {
                Err(invalid("code", "invalid"))
            };
        }
        self.attempts = 0;
        Ok(())
    }
}

pub(crate) fn check_cooldown(resend_at: i64, now: i64) -> Result<(), ApiError> {
    if let Ok(wait) = u64::try_from(resend_at.saturating_sub(now))
        && wait > 0
    {
        return Err(ApiError::scoped_rate_limited(
            wait,
            RateLimitScope::Endpoint,
        ));
    }
    Ok(())
}

pub(crate) fn expired() -> ApiError {
    ApiError::new(BusinessCode::ChallengeExpired)
}

pub(crate) fn valid_id(value: &str) -> bool {
    value.len() == 32
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

pub(crate) fn digest(key: &str, parts: &[&str]) -> Result<String, ApiError> {
    let mut mac =
        Hmac::<Sha256>::new_from_slice(key.as_bytes()).map_err(|_| ApiError::internal())?;
    for part in parts {
        mac.update(part.as_bytes());
        mac.update(&[0]);
    }
    Ok(hex::encode(mac.finalize().into_bytes()))
}

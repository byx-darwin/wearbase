//! Purpose-specific, session-bound email verification with bounded sends and attempts.

use std::fmt;

use serde::{Deserialize, Serialize};
use subtle::ConstantTimeEq;
use time::{Duration, OffsetDateTime};

use crate::{
    domain::{ApiError, BusinessCode, FieldError, totp::random_hex},
    proto::admin::v1,
    service::rfc3339,
    store::SessionRecord,
};

const SEND_COOLDOWN: i64 = 60;
const SEND_WINDOW: i64 = 3600;
const MAX_SENDS: usize = 5;
const MAX_ATTEMPTS: u8 = 5;
const CODE_RANGE: u32 = 1_000_000;
const SAMPLE_MAX: u32 = u32::MAX - u32::MAX % CODE_RANGE;

#[derive(Default, Deserialize, Serialize)]
pub(crate) struct ProfileEmail {
    verified: Option<String>,
    pending: Option<PendingEmail>,
    sent_at: Vec<i64>,
}

#[derive(Deserialize, Serialize)]
struct PendingEmail {
    challenge: String,
    session_id: String,
    target: String,
    code: String,
    expires_at: i64,
    attempts_left: u8,
}

impl fmt::Debug for ProfileEmail {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("ProfileEmail")
            .field("verified", &self.verified.is_some())
            .field("pending", &self.pending.is_some())
            .finish_non_exhaustive()
    }
}

impl ProfileEmail {
    pub(crate) fn view(&self) -> v1::GetProfileEmailResponse {
        v1::GetProfileEmailResponse {
            email: self.verified.clone(),
        }
    }

    pub(crate) fn issue(
        &mut self,
        session: &SessionRecord,
        target: &str,
        now: OffsetDateTime,
    ) -> Result<(v1::SendProfileEmailCodeResponse, String), ApiError> {
        if self.verified.as_deref() == Some(target) {
            return Err(ApiError::invalid_field(vec![FieldError {
                field: "email",
                reason: "already_bound",
            }]));
        }
        let timestamp = now.unix_timestamp();
        self.sent_at
            .retain(|instant| instant.saturating_add(SEND_WINDOW) > timestamp);
        let cooldown = self
            .sent_at
            .last()
            .map_or(0, |instant| instant.saturating_add(SEND_COOLDOWN));
        let window = if self.sent_at.len() >= MAX_SENDS {
            self.sent_at
                .first()
                .copied()
                .unwrap_or_default()
                .saturating_add(SEND_WINDOW)
        } else {
            0
        };
        if let Ok(wait) = u64::try_from(cooldown.max(window).saturating_sub(timestamp))
            && wait > 0
        {
            return Err(ApiError::scoped_rate_limited(
                wait,
                crate::domain::ratelimit::RateLimitScope::Endpoint,
            ));
        }

        let challenge = random_hex(16)?;
        let expires_at = (now + Duration::minutes(5)).min(session.expires_at);
        let code = generate_code()?;
        self.pending = Some(PendingEmail {
            challenge: challenge.clone(),
            session_id: session.public_id.clone(),
            target: target.to_owned(),
            code: code.clone(),
            expires_at: expires_at.unix_timestamp(),
            attempts_left: MAX_ATTEMPTS,
        });
        self.sent_at.push(timestamp);
        Ok((
            v1::SendProfileEmailCodeResponse {
                challenge,
                expires_at: rfc3339(expires_at),
            },
            code,
        ))
    }

    pub(crate) fn cancel(&mut self, challenge: &str) {
        if self
            .pending
            .as_ref()
            .is_some_and(|pending| pending.challenge == challenge)
        {
            self.pending = None;
        }
    }

    pub(crate) fn confirm(
        &mut self,
        session: &SessionRecord,
        request: &v1::ConfirmProfileEmailRequest,
        now: OffsetDateTime,
    ) -> Result<v1::GetProfileEmailResponse, ApiError> {
        let pending = self.pending.as_mut().ok_or_else(expired)?;
        if pending.expires_at <= now.unix_timestamp() {
            self.pending = None;
            return Err(expired());
        }
        if pending.challenge != request.challenge || pending.session_id != session.public_id {
            return Err(expired());
        }
        if !bool::from(pending.code.as_bytes().ct_eq(request.code.as_bytes())) {
            pending.attempts_left = pending.attempts_left.saturating_sub(1);
            if pending.attempts_left == 0 {
                self.pending = None;
                return Err(expired());
            }
            return Err(ApiError::invalid_field(vec![FieldError {
                field: "code",
                reason: "invalid",
            }]));
        }
        self.verified = Some(pending.target.clone());
        self.pending = None;
        Ok(self.view())
    }

    pub(crate) fn seal(&self) -> Result<String, ApiError> {
        let plaintext = serde_json::to_string(self).map_err(|_| ApiError::internal())?;
        laravel::crypt::encrypt_string(&plaintext).map_err(unavailable)
    }

    pub(crate) fn open(ciphertext: &str) -> Result<Self, ApiError> {
        let plaintext = laravel::crypt::decrypt_string(ciphertext).map_err(unavailable)?;
        serde_json::from_str(&plaintext).map_err(unavailable)
    }
}

pub(crate) fn generate_code() -> Result<String, ApiError> {
    loop {
        let mut bytes = [0_u8; 4];
        getrandom::getrandom(&mut bytes).map_err(|_| ApiError::internal())?;
        let sample = u32::from_ne_bytes(bytes);
        if sample < SAMPLE_MAX {
            return Ok(format!("{:06}", sample % CODE_RANGE));
        }
    }
}

pub(crate) fn expired() -> ApiError {
    ApiError::new(BusinessCode::ChallengeExpired)
}

pub(crate) fn unavailable<T>(_: T) -> ApiError {
    ApiError::new(BusinessCode::ServiceUnavailable)
}

#[cfg(test)]
mod tests {
    use super::*;

    const EMAIL: &str = "fixture@example.test";

    fn session(id: &str, now: OffsetDateTime) -> SessionRecord {
        SessionRecord {
            token: String::new(),
            public_id: id.to_owned(),
            user_id: "test-user".to_owned(),
            permissions: Vec::new(),
            expires_at: now + Duration::hours(2),
            csrf_token: String::new(),
        }
    }

    #[test]
    fn test_should_cap_code_attempts_and_preserve_previous_address() -> anyhow::Result<()> {
        let now = OffsetDateTime::from_unix_timestamp(1_900_000_000)?;
        let current = session("a", now);
        let other = session("b", now);
        let mut state = ProfileEmail::default();
        let (first, code) = state.issue(&current, EMAIL, now)?;
        let request = v1::ConfirmProfileEmailRequest {
            challenge: first.challenge,
            code,
        };
        assert!(matches!(state.confirm(&other, &request, now), Err(error)
            if error.code() == BusinessCode::ChallengeExpired));
        assert_eq!(
            state.confirm(&current, &request, now)?.email.as_deref(),
            Some(EMAIL)
        );
        assert!(matches!(state.confirm(&current, &request, now), Err(error)
            if error.code() == BusinessCode::ChallengeExpired));

        let resend = now + Duration::seconds(SEND_COOLDOWN);
        let (second, correct_code) = state.issue(&current, "new@example.test", resend)?;
        let bad = v1::ConfirmProfileEmailRequest {
            challenge: second.challenge.clone(),
            code: if correct_code == "123456" {
                "123457"
            } else {
                "123456"
            }
            .to_owned(),
        };
        for _ in 1..MAX_ATTEMPTS {
            assert!(matches!(state.confirm(&current, &bad, resend), Err(error)
                if error.code() == BusinessCode::InvalidField));
        }
        assert!(matches!(state.confirm(&current, &bad, resend), Err(error)
            if error.code() == BusinessCode::ChallengeExpired));
        let good = v1::ConfirmProfileEmailRequest {
            challenge: second.challenge,
            code: correct_code,
        };
        assert!(matches!(state.confirm(&current, &good, resend), Err(error)
            if error.code() == BusinessCode::ChallengeExpired));
        assert_eq!(state.view().email.as_deref(), Some(EMAIL));
        let retry = resend + Duration::seconds(SEND_COOLDOWN);
        let (replacement, code) = state.issue(&current, "new@example.test", retry)?;
        let request = v1::ConfirmProfileEmailRequest {
            challenge: replacement.challenge,
            code,
        };
        assert_eq!(
            state.confirm(&current, &request, retry)?.email.as_deref(),
            Some("new@example.test")
        );
        Ok(())
    }

    #[test]
    fn test_should_bound_email_sends_across_sessions() -> anyhow::Result<()> {
        let now = OffsetDateTime::from_unix_timestamp(1_900_000_000)?;
        let current = session("a", now);
        let other = session("b", now);
        let mut state = ProfileEmail::default();
        let _ = state.issue(&current, EMAIL, now)?;
        assert!(matches!(state.issue(&other, EMAIL, now), Err(error)
            if error.retry_after_seconds() == Some(60)));
        let mut send_at = now;
        for _ in 1..MAX_SENDS {
            send_at += Duration::seconds(SEND_COOLDOWN);
            let _ = state.issue(&current, EMAIL, send_at)?;
        }
        let limited = send_at + Duration::seconds(SEND_COOLDOWN);
        assert!(matches!(state.issue(&other, EMAIL, limited), Err(error)
            if error.retry_after_seconds() == Some(3300)));
        let _ = state.issue(&other, EMAIL, now + Duration::seconds(SEND_WINDOW))?;
        Ok(())
    }
}

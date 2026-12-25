//! One-use replacement tickets bind the login session to the current authenticator.

use secrecy::{ExposeSecret, SecretString};
use serde::{Deserialize, Serialize};
use subtle::ConstantTimeEq;
use time::OffsetDateTime;

use crate::{
    domain::{ApiError, BusinessCode, TotpSecret},
    modules::iam::confirmation::credential_digest,
    proto::admin::v1,
    store::{ChallengePurpose, ChallengeRecord, SessionRecord, TotpBinding},
};

const TICKET_KIND: &str = "wearbase.totp-replacement.v1";

#[derive(Deserialize, Serialize)]
pub(crate) struct ReplacementTicket {
    kind: String,
    session_id: String,
    binding_digest: String,
    secret: String,
    expires_at: i64,
}

impl ReplacementTicket {
    pub(crate) fn issue(
        binding: &TotpBinding,
        session: &SessionRecord,
        expires_at: OffsetDateTime,
    ) -> Result<v1::BeginTotpReplacementResponse, ApiError> {
        let enrollment = TotpSecret::generate(&session.user_id)?;
        let ticket = Self {
            kind: TICKET_KIND.to_owned(),
            session_id: session.public_id.clone(),
            binding_digest: credential_digest(binding.secret.expose_secret())?,
            secret: enrollment.secret().to_owned(),
            expires_at: expires_at.min(session.expires_at).unix_timestamp(),
        };
        let plaintext = serde_json::to_string(&ticket).map_err(|_| ApiError::internal())?;
        let encrypted = laravel::crypt::encrypt_string(&plaintext).map_err(unavailable)?;
        Ok(v1::BeginTotpReplacementResponse {
            secret: ticket.secret,
            otpauth_uri: enrollment.otpauth_uri(),
            ticket: encrypted,
        })
    }

    pub(crate) fn open(
        encrypted: &str,
        session: &SessionRecord,
        now: OffsetDateTime,
    ) -> Result<Self, ApiError> {
        if encrypted.is_empty() || encrypted.len() > 2048 {
            return Err(expired());
        }
        let plaintext = laravel::crypt::decrypt_string(encrypted).map_err(|_| expired())?;
        let ticket: Self = serde_json::from_str(&plaintext).map_err(|_| expired())?;
        if ticket.kind != TICKET_KIND
            || ticket.session_id != session.public_id
            || ticket.expires_at <= now.unix_timestamp()
        {
            return Err(expired());
        }
        Ok(ticket)
    }

    pub(crate) fn verify(
        &self,
        binding: &TotpBinding,
        now: OffsetDateTime,
    ) -> Result<TotpBinding, ApiError> {
        let current = credential_digest(binding.secret.expose_secret())?;
        if self.expires_at <= now.unix_timestamp()
            || !bool::from(self.binding_digest.as_bytes().ct_eq(current.as_bytes()))
        {
            return Err(expired());
        }
        Ok(TotpBinding {
            secret: SecretString::from(self.secret.clone()),
            last_step: None,
        })
    }
}

pub(crate) fn expired() -> ApiError {
    ApiError::new(BusinessCode::ChallengeExpired)
}

pub(crate) fn unavailable<T>(_: T) -> ApiError {
    ApiError::new(BusinessCode::ServiceUnavailable)
}

pub(crate) fn check_challenge(
    challenge: Option<&ChallengeRecord>,
    session: &SessionRecord,
    now: OffsetDateTime,
) -> Result<(), ApiError> {
    if challenge.is_some_and(|challenge| {
        challenge.expires_at > now
            && challenge.purpose == ChallengePurpose::ReplaceTotp
            && challenge.subject == session.public_id
    }) {
        return Ok(());
    }
    Err(expired())
}

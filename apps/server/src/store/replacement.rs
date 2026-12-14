//! Authenticator replacement shared by the memory and PostgreSQL stores.

use std::collections::HashSet;

use secrecy::{ExposeSecret, SecretString};
use serde::{Deserialize, Serialize};
use subtle::ConstantTimeEq;
use time::OffsetDateTime;

use super::{ChallengePurpose, ChallengeRecord, SessionRecord, Store, TotpBinding, WriteAuth};
use crate::{
    domain::{
        ApiError, BusinessCode, TotpSecret, TotpVerifier, VerifyOutcome, audit::AuditWrite,
        confirmation::credential_digest,
    },
    proto::admin::v1,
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
        code: &str,
        now: OffsetDateTime,
    ) -> Result<TotpBinding, ApiError> {
        let current = credential_digest(binding.secret.expose_secret())?;
        if self.expires_at <= now.unix_timestamp()
            || !bool::from(self.binding_digest.as_bytes().ct_eq(current.as_bytes()))
        {
            return Err(expired());
        }
        let VerifyOutcome::Matched { step } = TotpVerifier::verify(&self.secret, code, now) else {
            return Err(ApiError::new(BusinessCode::InvalidTotpCode));
        };
        Ok(TotpBinding {
            secret: SecretString::from(self.secret.clone()),
            last_step: Some(step),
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

pub(crate) fn write_auth(session: &SessionRecord) -> WriteAuth<'_> {
    WriteAuth {
        operator_user_id: &session.user_id,
        session_token: &session.token,
        required: &[],
    }
}

pub(super) fn check_memory_session(
    state: &super::State,
    session: &SessionRecord,
    now: OffsetDateTime,
) -> Result<(), ApiError> {
    if state
        .sessions
        .get(&session.token)
        .is_some_and(|current| current.expires_at > now && current.public_id == session.public_id)
    {
        return Ok(());
    }
    Err(ApiError::new(BusinessCode::Unauthenticated))
}

impl Store {
    pub(crate) async fn begin_totp_replacement(
        &self,
        session: &SessionRecord,
        request: &v1::BeginTotpReplacementRequest,
        now: OffsetDateTime,
        expires_at: OffsetDateTime,
    ) -> Result<v1::BeginTotpReplacementResponse, ApiError> {
        match self {
            Self::Memory(store) => {
                let mut state = store.lock().await;
                check_memory_session(&state, session, now)?;
                check_challenge(state.challenges.get(&request.challenge), session, now)?;
                let binding = state.totp.get_mut(&session.user_id).ok_or_else(expired)?;
                let step = binding.fresh_step(&request.code, now)?;
                let response = ReplacementTicket::issue(binding, session, expires_at)?;
                binding.last_step = Some(step);
                state.challenges.remove(&request.challenge);
                Ok(response)
            }
            Self::Sql(store) => {
                store
                    .begin_totp_replacement(session, request, now, expires_at)
                    .await
            }
        }
    }

    pub(crate) async fn confirm_totp_replacement(
        &self,
        session: &SessionRecord,
        ticket: &ReplacementTicket,
        code: &str,
        now: OffsetDateTime,
        event: Option<&AuditWrite>,
    ) -> Result<(), ApiError> {
        match self {
            Self::Memory(store) => {
                let mut state = store.lock().await;
                check_memory_session(&state, session, now)?;
                let binding = state.totp.get(&session.user_id).ok_or_else(expired)?;
                let replacement = ticket.verify(binding, code, now)?;
                let keys = state
                    .sessions
                    .values()
                    .filter(|record| record.user_id == session.user_id)
                    .map(|record| credential_digest(&record.token))
                    .collect::<Result<HashSet<_>, _>>()?;
                state.totp.insert(session.user_id.clone(), replacement);
                state.confirmations.revoke_step_up(&keys);
                if let Some(event) = event {
                    state.audit.append(event);
                }
                Ok(())
            }
            Self::Sql(store) => {
                store
                    .confirm_totp_replacement(session, ticket, code, now, event)
                    .await
            }
        }
    }
}

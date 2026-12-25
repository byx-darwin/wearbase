//! Session-bound enterprise reauthentication for an authenticator change.

use time::OffsetDateTime;

use super::StartLoginOutcome;
use crate::{
    domain::{ApiError, BusinessCode, FieldError},
    modules::{audit::domain::AuditWrite, identity::replacement::ReplacementTicket},
    proto::admin::v1,
    service::{AppState, Principal},
    shared::guards,
    store::{ChallengePurpose, SessionRecord},
};

pub(crate) fn nonce_binding(nonce: &str, session: &SessionRecord) -> String {
    format!("{nonce}:{}", session.public_id)
}

fn check_token(token: &str) -> Result<(), ApiError> {
    if token.len() != 32 || !token.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return Err(ApiError::new(BusinessCode::ChallengeExpired));
    }
    Ok(())
}

pub(crate) async fn start(
    state: &AppState,
    session: &SessionRecord,
    now: OffsetDateTime,
) -> Result<StartLoginOutcome, ApiError> {
    super::start_authorization(state, ChallengePurpose::ReplaceTotp, Some(session), now).await
}

pub(crate) async fn verify_identity(
    state: &AppState,
    session: &SessionRecord,
    browser_nonce: &str,
    request: &v1::CompleteEnterpriseLoginRequest,
    now: OffsetDateTime,
) -> Result<v1::VerifyTotpReplacementIdentityResponse, ApiError> {
    super::enabled_provider(state)?;
    check_token(&request.state)?;
    if !matches!(browser_nonce.len(), 32 | 64)
        || !browser_nonce.bytes().all(|byte| byte.is_ascii_hexdigit())
    {
        return Err(ApiError::new(BusinessCode::ChallengeExpired));
    }
    if request.code.is_empty() || request.code.len() > 4096 {
        return Err(ApiError::invalid_field(vec![FieldError {
            field: "code",
            reason: "invalid",
        }]));
    }
    if state
        .store
        .consume_login_state(&request.state, &nonce_binding(browser_nonce, session), now)
        .await?
        != Some(ChallengePurpose::ReplaceTotp)
    {
        return Err(ApiError::new(BusinessCode::ChallengeExpired));
    }
    let identity = state
        .verifier
        .verify(&request.code, browser_nonce, now)
        .await?
        .ok_or_else(|| ApiError::new(BusinessCode::PermissionDenied))?;
    if state
        .store
        .admitted_user_id(&identity.subject)
        .await?
        .as_deref()
        != Some(&session.user_id)
    {
        return Err(ApiError::new(BusinessCode::PermissionDenied));
    }
    let challenge = state
        .store
        .create_challenge(
            &session.public_id,
            ChallengePurpose::ReplaceTotp,
            false,
            now + state.config.challenge_ttl,
        )
        .await?;
    Ok(v1::VerifyTotpReplacementIdentityResponse { challenge })
}

pub(crate) async fn begin(
    state: &AppState,
    session: &SessionRecord,
    request: &v1::BeginTotpReplacementRequest,
    now: OffsetDateTime,
) -> Result<v1::BeginTotpReplacementResponse, ApiError> {
    check_token(&request.challenge)?;
    state
        .store
        .begin_totp_replacement(session, request, now, now + state.config.challenge_ttl)
        .await
}

pub(crate) async fn confirm(
    state: &AppState,
    _principal: &Principal,
    session_token: &str,
    request: &v1::ConfirmTotpReplacementRequest,
    now: OffsetDateTime,
    event: Option<&AuditWrite>,
) -> Result<v1::ConfirmTotpReplacementResponse, ApiError> {
    let session = guards::resolve_session(state, Some(session_token), now).await?;
    let ticket = ReplacementTicket::open(&request.ticket, &session, now)?;
    state
        .store
        .confirm_totp_replacement(&session, &ticket, now, event)
        .await?;
    Ok(v1::ConfirmTotpReplacementResponse {})
}

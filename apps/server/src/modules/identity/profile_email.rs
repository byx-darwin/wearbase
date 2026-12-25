//! Self-service verification through the deployment's configured SMTP connection.

use time::OffsetDateTime;

use crate::{
    domain::{ApiError, BusinessCode, FieldError},
    integrations::{aws_sandbox::Rendered, smtp_profiles::canonical_address},
    modules::audit::domain::AuditWrite,
    proto::admin::v1,
    service::{AppState, Principal},
    shared::{guards, random::random_hex},
    store::SessionRecord,
};

pub(crate) async fn get(
    state: &AppState,
    session: &SessionRecord,
) -> Result<v1::GetProfileEmailResponse, ApiError> {
    state.store.profile_email(session).await
}

pub(crate) async fn send(
    state: &AppState,
    session: &SessionRecord,
    request: &v1::SendProfileEmailCodeRequest,
    now: OffsetDateTime,
) -> Result<v1::SendProfileEmailCodeResponse, ApiError> {
    let target = canonical_address(&request.email).ok_or_else(|| {
        ApiError::invalid_field(vec![FieldError {
            field: "email",
            reason: "invalid",
        }])
    })?;
    let provider = v1::IntegrationProvider::Smtp;
    let config = state
        .store
        .integration_config(provider, &session.self_service_auth(), state.clock.as_ref())
        .await?;
    let managed_profile;
    let profile = if let Some(sealed) = &config.managed_ciphertext {
        managed_profile = state.integrations.decode_managed_smtp(sealed)?;
        &managed_profile
    } else {
        state
            .integrations
            .require_profile(provider, &config.credential_ref)
            .map_err(|_| ApiError::new(BusinessCode::ServiceUnavailable))?
    };
    let target = profile.smtp_target(&target).map_err(|_| {
        ApiError::invalid_field(vec![FieldError {
            field: "email",
            reason: "not_in_smtp_allowlist",
        }])
    })?;
    let message_id = random_hex(16)?;
    let (response, code) = state
        .store
        .issue_profile_email(session, &target, now)
        .await?;
    let text = format!("WearBase 邮箱验证码：{code}。验证码 5 分钟内有效。");
    let message = Rendered {
        subject: Some("WearBase 邮箱验证"),
        text: Some(&text),
        html: None,
    };
    if state
        .integrations
        .send_smtp(profile, &target, &message, &message_id)
        .await
        .is_err()
    {
        state
            .store
            .cancel_profile_email(session, &response.challenge, state.now())
            .await?;
        return Err(ApiError::new(BusinessCode::ServiceUnavailable));
    }
    Ok(response)
}

pub(crate) async fn confirm(
    state: &AppState,
    _principal: &Principal,
    session_token: &str,
    request: &v1::ConfirmProfileEmailRequest,
    now: OffsetDateTime,
    event: Option<&AuditWrite>,
) -> Result<v1::GetProfileEmailResponse, ApiError> {
    if request.challenge.len() != 32
        || !request
            .challenge
            .bytes()
            .all(|byte| byte.is_ascii_hexdigit())
    {
        return Err(ApiError::new(BusinessCode::ChallengeExpired));
    }
    if request.code.len() != 6 || !request.code.bytes().all(|byte| byte.is_ascii_digit()) {
        return Err(ApiError::invalid_field(vec![FieldError {
            field: "code",
            reason: "invalid",
        }]));
    }
    let session = guards::resolve_session(state, Some(session_token), now).await?;
    state
        .store
        .confirm_profile_email(&session, request, now, event)
        .await
}

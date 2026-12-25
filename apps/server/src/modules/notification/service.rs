//! Notification configuration, templates and delivery.

mod domestic;
mod email;
pub(crate) mod sms_scene;
mod sms_test;

pub(crate) use sms_scene::list as list_sms_scenes;
pub(crate) use sms_test::{start as start_sms_scene_test, verify as verify_sms_scene_test};

use crate::{
    domain::{ApiError, BusinessCode, Permission, invalid},
    integrations::aws_sandbox::{Rendered, SandboxError, SandboxOutcome},
    modules::{
        audit::domain::AuditWrite,
        iam::security::write_auth,
        notification::domain::{render_template, validate_template},
    },
    proto::admin::{v1, v1::IntegrationProvider},
    service::{AppState, Principal},
    shared::{
        channels::{
            authorize, load_result, new_result, recorded_unavailable, result_view, set_config,
        },
        integration::{
            ChannelConfig, IntegrationFamily, ResultStatus, SendBinding, TestResult, is_identifier,
        },
    },
    store::WriteAuth,
};

pub(crate) async fn set_notification_config(
    state: &AppState,
    principal: &Principal,
    session: &str,
    request: &v1::SetIntegrationConfigRequest,
    _now: time::OffsetDateTime,
    audit: Option<&AuditWrite>,
) -> Result<v1::IntegrationConfig, ApiError> {
    set_config(
        state,
        principal,
        session,
        request,
        audit,
        IntegrationFamily::Notification,
    )
    .await
}

fn template_access(principal: &Principal) -> Result<[Permission; 1], ApiError> {
    if principal.can(Permission::NotificationTemplate) {
        Ok([Permission::NotificationTemplate])
    } else {
        authorize(principal, Permission::NotificationTest)
    }
}

pub(crate) async fn list_templates(
    state: &AppState,
    principal: &Principal,
    session: &str,
    request: &v1::ListNotificationTemplatesRequest,
) -> Result<v1::ListNotificationTemplatesResponse, ApiError> {
    let required = template_access(principal)?;
    IntegrationFamily::Notification.provider(request.provider)?;
    let auth = write_auth(principal, session, &required);
    Ok(v1::ListNotificationTemplatesResponse {
        items: state
            .store
            .notification_templates(request.provider, &auth, state.clock.as_ref())
            .await?,
    })
}

pub(crate) async fn save_template(
    state: &AppState,
    principal: &Principal,
    session: &str,
    request: &v1::SaveNotificationTemplateRequest,
) -> Result<v1::IntegrationTemplate, ApiError> {
    let required = authorize(principal, Permission::NotificationTemplate)?;
    let template = request
        .template
        .as_ref()
        .ok_or_else(|| invalid("template", "required"))?;
    validate_template(template)?;
    if request.expected_revision < 0 {
        return Err(invalid("expectedRevision", "invalid"));
    }
    let auth = write_auth(principal, session, &required);
    state
        .store
        .save_notification_template(
            template.clone(),
            request.expected_revision,
            &auth,
            state.clock.as_ref(),
        )
        .await
}

async fn load_template(
    state: &AppState,
    provider: i32,
    id: &str,
    auth: &WriteAuth<'_>,
) -> Result<v1::IntegrationTemplate, ApiError> {
    IntegrationFamily::Notification.provider(provider)?;
    if !is_identifier(id, 64) {
        return Err(invalid("templateId", "invalid"));
    }
    state
        .store
        .notification_templates(provider, auth, state.clock.as_ref())
        .await?
        .into_iter()
        .find(|item| item.template_id == id)
        .ok_or_else(|| invalid("templateId", "unknown_for_channel"))
}

pub(crate) async fn preview_template(
    state: &AppState,
    principal: &Principal,
    session: &str,
    request: &v1::PreviewNotificationRequest,
) -> Result<v1::NotificationPreview, ApiError> {
    let required = template_access(principal)?;
    let auth = write_auth(principal, session, &required);
    let template = load_template(state, request.provider, &request.template_id, &auth).await?;
    render_template(&template, &request.variables)
}

/// Reserve before any external submission. On a retry, only return the
/// current redacted view, never a cached session or a previous HTTP response.
async fn reserve_send(
    state: &AppState,
    config: &ChannelConfig,
    auth: &WriteAuth<'_>,
    request: &v1::SendTestNotificationRequest,
    target: &str,
    record: &mut TestResult,
) -> Result<Option<v1::IntegrationResult>, ApiError> {
    let key = state
        .integrations
        .digest_key()
        .ok_or_else(|| ApiError::new(BusinessCode::ServiceUnavailable))?;
    record.send = Some(SendBinding::new(
        key,
        auth.operator_user_id,
        request,
        target,
    )?);
    let existing = state
        .store
        .start_integration_result(record, config.revision, auth, state.clock.as_ref())
        .await?;
    let Some(previous) = existing else {
        return Ok(None);
    };
    if previous.occurred_at
        < state
            .integrations
            .cutoff(IntegrationFamily::Notification, state.now())
    {
        return Err(invalid("idempotencyKey", "expired"));
    }
    result_view(previous).map(Some)
}

pub(crate) async fn send_test(
    state: &AppState,
    principal: &Principal,
    session: &str,
    request: &v1::SendTestNotificationRequest,
) -> Result<v1::IntegrationResult, ApiError> {
    let required = authorize(principal, Permission::NotificationTest)?;
    let provider = IntegrationFamily::Notification.provider(request.provider)?;
    let auth = write_auth(principal, session, &required);
    let config = state
        .store
        .integration_config(provider, &auth, state.clock.as_ref())
        .await?;
    let managed_profile;
    let profile = if let Some(sealed) = &config.managed_ciphertext {
        managed_profile = state.integrations.decode_managed_smtp(sealed)?;
        &managed_profile
    } else {
        state
            .integrations
            .require_profile(provider, &config.credential_ref)?
    };
    let template = load_template(state, request.provider, &request.template_id, &auth).await?;
    if provider.is_domestic_sms() {
        return domestic::send(state, profile, &config, &auth, request, &template).await;
    }
    let preview = render_template(&template, &request.variables)?;
    if provider == IntegrationProvider::Smtp {
        email::send(state, profile, &config, &auth, request, &preview).await
    } else {
        send_aws_sandbox(state, profile, &config, &auth, request, &preview).await
    }
}

async fn send_aws_sandbox(
    state: &AppState,
    profile: &crate::integrations::IntegrationProfile,
    config: &ChannelConfig,
    auth: &WriteAuth<'_>,
    request: &v1::SendTestNotificationRequest,
    preview: &v1::NotificationPreview,
) -> Result<v1::IntegrationResult, ApiError> {
    let raw_target = &request.target;
    state
        .integrations
        .validate_target(profile, raw_target)
        .map_err(|_| invalid("target", "simulator_required"))?;
    let provider = profile.provider;
    let message = Rendered {
        subject: preview.subject.as_deref(),
        text: preview.text.as_deref(),
        html: preview.html.as_deref(),
    };
    let target = match provider {
        IntegrationProvider::AwsSms => "*** 模拟号码",
        _ => "***@simulator.amazonses.com",
    };
    let mut record = new_result(state, provider, "SEND", target.to_owned(), config)?;
    if let Some(previous) =
        reserve_send(state, config, auth, request, raw_target, &mut record).await?
    {
        return Ok(previous);
    }
    let preflight = state
        .integrations
        .preflight(profile, raw_target, state.now())
        .await;
    let submission_started = preflight.is_ok();
    let submission = if let Err(error) = preflight {
        Err(error)
    } else {
        if let Err(error) = recheck_notification_config(state, provider, config, auth).await {
            record.status = ResultStatus::Failed;
            record.reason = Some("request_changed".to_owned());
            state
                .store
                .finish_integration_result(&record)
                .await
                .map_err(|_| recorded_unavailable(&record.id))?;
            return Err(error);
        }
        state
            .integrations
            .send(profile, raw_target, &record.id, &message, state.now())
            .await
    };
    let unavailable = match submission {
        Ok(message_id) => {
            record.message_id = Some(message_id);
            false
        }
        Err(SandboxError::Unavailable) => {
            if !submission_started {
                record.status = ResultStatus::Failed;
            }
            record.reason = Some("provider_unavailable".to_owned());
            true
        }
        Err(SandboxError::Rejected | SandboxError::InvalidTarget) => {
            record.status = ResultStatus::Failed;
            record.reason = Some("provider_rejected".to_owned());
            false
        }
    };
    state
        .store
        .finish_integration_result(&record)
        .await
        .map_err(|_| recorded_unavailable(&record.id))?;
    if unavailable {
        return Err(recorded_unavailable(&record.id));
    }
    result_view(record)
}

async fn recheck_notification_config(
    state: &AppState,
    provider: IntegrationProvider,
    expected: &ChannelConfig,
    auth: &WriteAuth<'_>,
) -> Result<(), ApiError> {
    let current = state
        .store
        .integration_config(provider, auth, state.clock.as_ref())
        .await?;
    if current.revision != expected.revision || current.credential_ref != expected.credential_ref {
        return Err(ApiError::new(BusinessCode::RevisionConflict));
    }
    Ok(())
}

pub(crate) async fn reconcile_notification(
    state: &AppState,
    provider: IntegrationProvider,
    credential_ref: &str,
) -> Result<(), ApiError> {
    let profile = state
        .integrations
        .require_profile(provider, credential_ref)?;
    let events = state
        .integrations
        .receive(profile, state.now())
        .await
        .map_err(|_| ApiError::new(BusinessCode::ServiceUnavailable))?;
    for event in events {
        let mut acknowledge = true;
        if let (Some(message), Some(outcome)) = (&event.message_id, event.outcome) {
            let (status, reason) = match outcome {
                SandboxOutcome::Succeeded => (ResultStatus::Succeeded, None),
                SandboxOutcome::Failed => (ResultStatus::Failed, Some("simulated_delivery_failed")),
            };
            acknowledge = state
                .store
                .apply_integration_event(
                    provider,
                    credential_ref,
                    event.record_id.as_deref(),
                    message,
                    status,
                    reason,
                )
                .await?;
        }
        if acknowledge {
            state
                .integrations
                .acknowledge(profile, &event.receipt_handle, state.now())
                .await
                .map_err(|_| ApiError::new(BusinessCode::ServiceUnavailable))?;
        }
    }
    Ok(())
}

pub(crate) async fn get_result(
    state: &AppState,
    principal: &Principal,
    session: &str,
    request: &v1::GetIntegrationResultRequest,
) -> Result<v1::IntegrationResult, ApiError> {
    let read = || {
        load_result(
            state,
            principal,
            session,
            request,
            IntegrationFamily::Notification,
        )
    };
    let mut record = read().await?;
    if record.status == ResultStatus::Pending && refresh_result(state, &record).await {
        record = read().await?;
    }
    result_view(record)
}

async fn refresh_result(state: &AppState, record: &TestResult) -> bool {
    if record.provider.is_domestic_sms() {
        domestic::refresh(state, record).await.unwrap_or(false)
    } else if record.provider == IntegrationProvider::Smtp {
        false
    } else {
        reconcile_notification(state, record.provider, &record.credential_ref)
            .await
            .is_ok()
    }
}

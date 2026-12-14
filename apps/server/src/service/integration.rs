//! Authorized object storage and notification sandbox operations.

mod domestic;
mod email;
pub(crate) mod sms_scene;
mod sms_test;
pub(crate) mod topology;

use super::{AppState, Principal, rfc3339, security::write_auth};
use crate::{
    domain::{
        ApiError, BusinessCode, Permission,
        audit::AuditWrite,
        integration::{
            ChannelConfig, IntegrationChange, IntegrationFamily, ManagedConnection, ResultStatus,
            TestResult, invalid, is_identifier, render_template, validate_template,
        },
        totp::random_hex,
    },
    integrations::{
        MANAGED_CONNECTION_REF,
        aws_sandbox::{Rendered, SandboxError, SandboxOutcome},
        object_storage::{MAX_OBJECT_BYTES, ObjectError},
    },
    proto::admin::v1::{self, IntegrationProvider},
    store::{SensitiveWrite, WriteAuth},
};

pub(crate) fn authorize(
    principal: &Principal,
    permission: Permission,
) -> Result<[Permission; 1], ApiError> {
    if principal.can(permission) {
        Ok([permission])
    } else {
        Err(ApiError::new(BusinessCode::PermissionDenied))
    }
}

#[allow(
    clippy::unused_async,
    reason = "uses the shared async integration dispatch"
)]
pub(crate) async fn list_providers(
    _state: &AppState,
    principal: &Principal,
    _session: &str,
    _request: &v1::ListIntegrationProvidersRequest,
    family: IntegrationFamily,
) -> Result<v1::ListIntegrationProvidersResponse, ApiError> {
    let granted = [
        family.config_permission(),
        family.test_permission(),
        family.read_permission(),
    ]
    .into_iter()
    .any(|permission| principal.can(permission))
        || (family == IntegrationFamily::Notification
            && principal.can(Permission::NotificationTemplate));
    if !granted {
        return Err(ApiError::new(BusinessCode::PermissionDenied));
    }
    let providers: &[IntegrationProvider] = match family {
        IntegrationFamily::Storage => &[IntegrationProvider::Oss, IntegrationProvider::Cos],
        IntegrationFamily::Notification => &[
            IntegrationProvider::AliyunSms,
            IntegrationProvider::TencentSms,
            IntegrationProvider::Smtp,
        ],
    };
    Ok(v1::ListIntegrationProvidersResponse {
        providers: providers.iter().copied().map(i32::from).collect(),
    })
}

pub(crate) use sms_scene::list as list_sms_scenes;
pub(crate) use sms_test::{start as start_sms_scene_test, verify as verify_sms_scene_test};
pub(crate) use topology::get as get_storage_topology;

fn config_view(
    state: &AppState,
    provider: IntegrationProvider,
    config: ChannelConfig,
) -> Result<v1::IntegrationConfig, ApiError> {
    let managed_storage_allowed = provider.family() == Some(IntegrationFamily::Storage)
        && state.integrations.managed_storage_allowed();
    let managed_storage = if managed_storage_allowed {
        config
            .managed_ciphertext
            .as_deref()
            .map(|sealed| state.integrations.managed_storage_view(provider, sealed))
            .transpose()?
    } else {
        None
    };
    let managed_smtp_allowed =
        provider == IntegrationProvider::Smtp && state.integrations.managed_smtp_allowed();
    let managed_smtp = if managed_smtp_allowed {
        config
            .managed_ciphertext
            .as_deref()
            .map(|sealed| state.integrations.managed_smtp_view(sealed))
            .transpose()?
    } else {
        None
    };
    Ok(v1::IntegrationConfig {
        provider: provider.into(),
        credential_ref: (config.revision > 0).then_some(config.credential_ref),
        revision: Some(config.revision),
        credential_refs: state.integrations.references(provider),
        managed_storage,
        managed_storage_allowed,
        managed_smtp,
        managed_smtp_allowed,
    })
}

pub(super) async fn prepare_config_change(
    state: &AppState,
    auth: &WriteAuth<'_>,
    change: IntegrationChange<'_>,
    input: Option<ManagedConnection<'_>>,
) -> Result<Option<String>, ApiError> {
    let Some(input) = input else {
        state
            .integrations
            .require_profile(change.provider, change.credential_ref)?;
        return Ok(None);
    };
    match input {
        ManagedConnection::Storage(_)
            if change.provider.family() != Some(IntegrationFamily::Storage) =>
        {
            return Err(invalid("storageConnection", "wrong_provider"));
        }
        ManagedConnection::Smtp(_) if change.provider != IntegrationProvider::Smtp => {
            return Err(invalid("smtpConnection", "wrong_provider"));
        }
        _ => {}
    }
    if change.credential_ref != MANAGED_CONNECTION_REF {
        let reason = match input {
            ManagedConnection::Storage(_) => "managed_storage_required",
            ManagedConnection::Smtp(_) => "managed_smtp_required",
        };
        return Err(invalid("credentialRef", reason));
    }
    let previous = if input.has_credentials() {
        None
    } else {
        let config = state
            .store
            .integration_config(change.provider, auth, state.clock.as_ref())
            .await?;
        change.next_revision(config.revision)?;
        config.managed_ciphertext
    };
    match input {
        ManagedConnection::Storage(input) => {
            state
                .integrations
                .prepare_managed_storage(change.provider, input, previous.as_deref())
        }
        ManagedConnection::Smtp(input) => state
            .integrations
            .prepare_managed_smtp(input, previous.as_deref()),
    }
    .map(Some)
}

pub(crate) async fn get_config(
    state: &AppState,
    principal: &Principal,
    session: &str,
    request: &v1::GetIntegrationConfigRequest,
    family: IntegrationFamily,
) -> Result<v1::IntegrationConfig, ApiError> {
    let required = authorize(principal, family.config_permission())?;
    let provider = family.provider(request.provider)?;
    let auth = write_auth(principal, session, &required);
    let config = state
        .store
        .integration_config(provider, &auth, state.clock.as_ref())
        .await?;
    config_view(state, provider, config)
}

async fn set_config(
    state: &AppState,
    principal: &Principal,
    session: &str,
    request: &v1::SetIntegrationConfigRequest,
    audit: Option<&AuditWrite>,
    family: IntegrationFamily,
) -> Result<v1::IntegrationConfig, ApiError> {
    let required = authorize(principal, family.config_permission())?;
    let provider = family.provider(request.provider)?;
    let connection = ManagedConnection::from_inputs(
        request.storage_connection.as_ref(),
        request.smtp_connection.as_ref(),
    )?;
    let change = IntegrationChange::new(
        request.provider,
        &request.credential_ref,
        request.expected_revision,
        connection,
    )?;
    let auth = write_auth(principal, session, &required);
    let managed_ciphertext = prepare_config_change(state, &auth, change, connection).await?;
    let write = SensitiveWrite {
        confirmation: None,
        step_up_token: super::iam::step_up_token(request.step_up_token.as_deref()),
        clock: state.clock.as_ref(),
        audit,
    };
    let config = state
        .store
        .set_integration_config(change, managed_ciphertext, &auth, write)
        .await?;
    config_view(state, provider, config)
}

pub(crate) async fn set_storage_config(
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
        IntegrationFamily::Storage,
    )
    .await
}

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

fn result_view(record: TestResult) -> Result<v1::IntegrationResult, ApiError> {
    let occurred_at = time::OffsetDateTime::from_unix_timestamp(record.occurred_at)
        .map_err(|_| ApiError::internal())?;
    Ok(v1::IntegrationResult {
        record_id: record.id,
        provider: record.provider.into(),
        operation: record.operation,
        status: record.status.code().to_owned(),
        target: Some(record.target),
        failure_reason: record.reason,
        occurred_at: rfc3339(occurred_at),
    })
}

fn new_result(
    state: &AppState,
    provider: IntegrationProvider,
    operation: &str,
    target: String,
    config: &ChannelConfig,
) -> Result<TestResult, ApiError> {
    Ok(TestResult {
        send: None,
        id: random_hex(16)?,
        provider,
        operation: operation.to_owned(),
        status: ResultStatus::Pending,
        target,
        reason: None,
        occurred_at: state.now().unix_timestamp(),
        credential_ref: config.credential_ref.clone(),
        message_id: None,
        sms_target_ciphertext: None,
    })
}

fn recorded_unavailable(id: &str) -> ApiError {
    ApiError::new(BusinessCode::ServiceUnavailable)
        .with_data(serde_json::json!({"integrationRecordId": id}))
}

pub(crate) async fn get_result(
    state: &AppState,
    principal: &Principal,
    session: &str,
    request: &v1::GetIntegrationResultRequest,
    family: IntegrationFamily,
) -> Result<v1::IntegrationResult, ApiError> {
    let required = authorize(principal, family.read_permission())?;
    if request.record_id.len() != 32
        || !request
            .record_id
            .bytes()
            .all(|value| value.is_ascii_hexdigit())
    {
        return Err(invalid("recordId", "invalid"));
    }
    let auth = write_auth(principal, session, &required);
    let cutoff = state.integrations.cutoff(family, state.now());
    let get = || {
        state.store.integration_result(
            family,
            &request.record_id,
            cutoff,
            &auth,
            state.clock.as_ref(),
        )
    };
    let mut record = get().await?;
    if family == IntegrationFamily::Notification && record.status == ResultStatus::Pending {
        let updated = if record.provider.is_domestic_sms() {
            domestic::refresh(state, &record).await.unwrap_or(false)
        } else if record.provider == IntegrationProvider::Smtp {
            false
        } else {
            reconcile_notification(state, record.provider, &record.credential_ref)
                .await
                .is_ok()
        };
        if updated {
            record = get().await?;
        }
    }
    result_view(record)
}

pub(crate) async fn put_object(
    state: &AppState,
    principal: &Principal,
    session: &str,
    request: &v1::PutTestObjectRequest,
) -> Result<v1::TestObjectResponse, ApiError> {
    storage_test(
        state,
        principal,
        session,
        request.provider,
        &request.object_key,
        Some(&request.content),
    )
    .await
}

pub(crate) async fn get_object(
    state: &AppState,
    principal: &Principal,
    session: &str,
    request: &v1::GetTestObjectRequest,
) -> Result<v1::TestObjectResponse, ApiError> {
    storage_test(
        state,
        principal,
        session,
        request.provider,
        &request.object_key,
        None,
    )
    .await
}

async fn storage_test(
    state: &AppState,
    principal: &Principal,
    session: &str,
    raw_provider: i32,
    key: &str,
    content: Option<&[u8]>,
) -> Result<v1::TestObjectResponse, ApiError> {
    let required = authorize(principal, IntegrationFamily::Storage.test_permission())?;
    let provider = IntegrationFamily::Storage.provider(raw_provider)?;
    if content.is_some_and(|bytes| bytes.len() > MAX_OBJECT_BYTES) {
        return Err(invalid("content", "too_large"));
    }
    let auth = write_auth(principal, session, &required);
    let config = state
        .store
        .integration_config(provider, &auth, state.clock.as_ref())
        .await?;
    let managed_profile;
    let profile = if let Some(sealed) = &config.managed_ciphertext {
        managed_profile = state
            .integrations
            .decode_managed_storage(provider, sealed)?;
        &managed_profile
    } else {
        state
            .integrations
            .require_profile(provider, &config.credential_ref)?
    };
    profile
        .validate_key(key)
        .map_err(|_| invalid("objectKey", "outside_test_space"))?;
    let operation = if content.is_some() { "PUT" } else { "GET" };
    let mut record = new_result(state, provider, operation, "测试对象".to_owned(), &config)?;
    state
        .store
        .start_integration_result(&record, config.revision, &auth, state.clock.as_ref())
        .await?;
    let result = if let Some(bytes) = content {
        state
            .integrations
            .put(profile, key, bytes, state.now())
            .await
            .map(|()| None)
    } else {
        state
            .integrations
            .get(profile, key, state.now())
            .await
            .map(Some)
    };
    let (content, unavailable) = match result {
        Ok(content) => {
            record.status = ResultStatus::Succeeded;
            (content, false)
        }
        Err(error) => {
            let reason = match error {
                ObjectError::InvalidTarget => "outside_test_space",
                ObjectError::Rejected => "provider_rejected",
                ObjectError::Unavailable => "provider_unavailable",
                ObjectError::TooLarge => "object_too_large",
            };
            let unavailable = matches!(error, ObjectError::Unavailable);
            if !unavailable || operation == "GET" {
                record.status = ResultStatus::Failed;
            }
            record.reason = Some(reason.to_owned());
            (None, unavailable)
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
    Ok(v1::TestObjectResponse {
        result: Some(result_view(record)?),
        content,
    })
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
    record.send = Some(crate::domain::integration::send::Binding::new(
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

// The two transports dispatch to the same concrete request, operation, and CSRF policy.
macro_rules! dispatch_integration {
    ($method:expr, $invoke:ident) => {
        match $method {
            "StorageService/ListProviders" => {
                $invoke!(
                    list_providers,
                    ListIntegrationProvidersRequest,
                    false,
                    Storage
                )
            }
            "NotificationService/ListProviders" => {
                $invoke!(
                    list_providers,
                    ListIntegrationProvidersRequest,
                    false,
                    Notification
                )
            }
            "StorageService/GetProviderConfig" => {
                $invoke!(get_config, GetIntegrationConfigRequest, false, Storage)
            }
            "StorageService/GetTopology" => {
                $invoke!(get_storage_topology, GetStorageTopologyRequest, false)
            }
            "StorageService/PutTestObject" => $invoke!(put_object, PutTestObjectRequest, true),
            "StorageService/GetTestObject" => $invoke!(get_object, GetTestObjectRequest, true),
            "StorageService/GetResult" => {
                $invoke!(get_result, GetIntegrationResultRequest, false, Storage)
            }
            "NotificationService/GetChannelConfig" => {
                $invoke!(get_config, GetIntegrationConfigRequest, false, Notification)
            }
            "NotificationService/ListSmsScenes" => {
                $invoke!(list_sms_scenes, ListSmsScenesRequest, false)
            }
            "NotificationService/ListTemplates" => {
                $invoke!(list_templates, ListNotificationTemplatesRequest, false)
            }
            "NotificationService/SaveTemplate" => {
                $invoke!(save_template, SaveNotificationTemplateRequest, true)
            }
            "NotificationService/PreviewTemplate" => {
                $invoke!(preview_template, PreviewNotificationRequest, false)
            }
            "NotificationService/StartSmsSceneTest" => {
                $invoke!(start_sms_scene_test, StartSmsSceneTestRequest, true)
            }
            "NotificationService/VerifySmsSceneTest" => {
                $invoke!(verify_sms_scene_test, VerifySmsSceneTestRequest, true)
            }
            "NotificationService/SendTest" => {
                $invoke!(send_test, SendTestNotificationRequest, true)
            }
            "NotificationService/GetResult" => {
                $invoke!(get_result, GetIntegrationResultRequest, false, Notification)
            }
            _ => Err(ApiError::new(BusinessCode::NotFound)),
        }
    };
}

pub(crate) use dispatch_integration;

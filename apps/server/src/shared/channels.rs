//! Shared channel access, encrypted configuration and test record queries.

use crate::{
    domain::{ApiError, BusinessCode, Permission, invalid},
    integrations::MANAGED_CONNECTION_REF,
    modules::{audit::domain::AuditWrite, iam::security::write_auth},
    proto::admin::{v1, v1::IntegrationProvider},
    service::{AppState, Principal, rfc3339},
    shared::{
        integration::{
            ChannelConfig, IntegrationChange, IntegrationFamily, ManagedConnection, ResultStatus,
            TestResult,
        },
        random::random_hex,
    },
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

async fn prepare_config_change(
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

pub(crate) async fn set_config(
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
    let change =
        IntegrationChange::new(provider, &request.credential_ref, request.expected_revision)?;
    let auth = write_auth(principal, session, &required);
    let managed_ciphertext = prepare_config_change(state, &auth, change, connection).await?;
    let write = SensitiveWrite {
        confirmation: None,
        clock: state.clock.as_ref(),
        audit,
    };
    let config = state
        .store
        .set_integration_config(change, managed_ciphertext, &auth, write)
        .await?;
    config_view(state, provider, config)
}

pub(crate) fn result_view(record: TestResult) -> Result<v1::IntegrationResult, ApiError> {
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

pub(crate) fn new_result(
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

pub(crate) fn recorded_unavailable(id: &str) -> ApiError {
    ApiError::new(BusinessCode::ServiceUnavailable)
        .with_data(serde_json::json!({"integrationRecordId": id}))
}

pub(crate) async fn load_result(
    state: &AppState,
    principal: &Principal,
    session: &str,
    request: &v1::GetIntegrationResultRequest,
    family: IntegrationFamily,
) -> Result<TestResult, ApiError> {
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
    state
        .store
        .integration_result(
            family,
            &request.record_id,
            cutoff,
            &auth,
            state.clock.as_ref(),
        )
        .await
}

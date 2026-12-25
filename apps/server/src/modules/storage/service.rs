//! Storage configuration and bounded object reads and writes.

use crate::{
    domain::{ApiError, invalid},
    integrations::object_storage::{MAX_OBJECT_BYTES, ObjectError},
    modules::{audit::domain::AuditWrite, iam::security::write_auth},
    proto::admin::v1,
    service::{AppState, Principal},
    shared::{
        channels::{
            authorize, load_result, new_result, recorded_unavailable, result_view, set_config,
        },
        integration::{IntegrationFamily, ResultStatus},
    },
};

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

pub(crate) async fn get_result(
    state: &AppState,
    principal: &Principal,
    session: &str,
    request: &v1::GetIntegrationResultRequest,
) -> Result<v1::IntegrationResult, ApiError> {
    result_view(
        load_result(
            state,
            principal,
            session,
            request,
            IntegrationFamily::Storage,
        )
        .await?,
    )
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

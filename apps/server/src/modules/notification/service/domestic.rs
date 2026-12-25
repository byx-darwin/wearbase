//! Staging-only, allowlisted sends and on-demand carrier receipts.

use laravel::crypt;
use secrecy::{ExposeSecret, SecretString};
use time::OffsetDateTime;

use super::{new_result, recorded_unavailable, result_view};
use crate::{
    domain::{ApiError, BusinessCode, invalid},
    integrations::{
        IntegrationProfile,
        domestic_sms::{SmsError, SmsOutcome, SmsSubmission},
    },
    modules::notification::domain::render_template,
    proto::admin::v1,
    service::AppState,
    shared::integration::{ChannelConfig, ResultStatus, TestResult},
    store::WriteAuth,
};

pub(super) async fn send(
    state: &AppState,
    profile: &IntegrationProfile,
    config: &ChannelConfig,
    auth: &WriteAuth<'_>,
    request: &v1::SendTestNotificationRequest,
    template: &v1::IntegrationTemplate,
) -> Result<v1::IntegrationResult, ApiError> {
    let number = SecretString::from(
        state
            .integrations
            .domestic_sms_target(profile, &request.target)?,
    );
    render_template(template, &request.variables)?;
    let template_id = template
        .provider_template_id
        .as_deref()
        .ok_or_else(|| invalid("providerTemplateId", "invalid_for_channel"))?;
    let variables = template
        .variables
        .iter()
        .map(|name| {
            let value = request.variables.get(name).ok_or_else(ApiError::internal)?;
            Ok((name.clone(), value.clone()))
        })
        .collect::<Result<Vec<_>, ApiError>>()?;
    let mut record = new_result(
        state,
        profile.provider,
        "SEND",
        "中国大陆测试号码 ***".to_owned(),
        config,
    )?;
    record.sms_target_ciphertext = Some(
        crypt::encrypt_string(number.expose_secret())
            .map_err(|_| ApiError::new(BusinessCode::ServiceUnavailable))?,
    );
    if let Some(previous) = super::reserve_send(
        state,
        config,
        auth,
        request,
        number.expose_secret(),
        &mut record,
    )
    .await?
    {
        return Ok(previous);
    }
    let submission = SmsSubmission {
        target: number.expose_secret(),
        template_id,
        variables: &variables,
        record_id: &record.id,
    };
    let outcome = state
        .integrations
        .send_domestic_sms(profile, &submission, state.now())
        .await;
    let unavailable = matches!(outcome, Err(SmsError::Unavailable));
    match outcome {
        Ok(message_id) => record.message_id = Some(message_id),
        Err(SmsError::Rejected) => {
            record.status = ResultStatus::Failed;
            record.reason = Some("provider_rejected".to_owned());
            record.sms_target_ciphertext = None;
        }
        Err(SmsError::Unavailable) => {
            record.reason = Some("provider_unavailable".to_owned());
            record.sms_target_ciphertext = None;
        }
    }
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

pub(super) async fn refresh(state: &AppState, record: &TestResult) -> Result<bool, ApiError> {
    let (Some(message_id), Some(ciphertext)) = (&record.message_id, &record.sms_target_ciphertext)
    else {
        return Ok(false);
    };
    let profile = state
        .integrations
        .require_profile(record.provider, &record.credential_ref)?;
    let number = SecretString::from(
        crypt::decrypt_string(ciphertext)
            .map_err(|_| ApiError::new(BusinessCode::ServiceUnavailable))?,
    );
    let submitted = OffsetDateTime::from_unix_timestamp(record.occurred_at)
        .map_err(|_| ApiError::internal())?;
    let Some(outcome) = state
        .integrations
        .domestic_sms_receipt(
            profile,
            number.expose_secret(),
            message_id,
            submitted,
            state.now(),
        )
        .await
        .map_err(|_| ApiError::new(BusinessCode::ServiceUnavailable))?
    else {
        return Ok(false);
    };
    let mut final_record = record.clone();
    final_record.sms_target_ciphertext = None;
    (final_record.status, final_record.reason) = match outcome {
        SmsOutcome::Succeeded => (ResultStatus::Succeeded, None),
        SmsOutcome::Failed => (ResultStatus::Failed, Some("delivery_failed".to_owned())),
    };
    state.store.finish_integration_result(&final_record).await?;
    Ok(true)
}

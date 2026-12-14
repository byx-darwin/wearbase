//! Staging SMTP tests record the relay's acceptance separately from delivery.

use super::{new_result, recorded_unavailable, result_view};
use crate::{
    domain::{
        ApiError,
        integration::{ChannelConfig, ResultStatus},
    },
    integrations::{IntegrationProfile, aws_sandbox::Rendered, smtp::SmtpError},
    proto::admin::v1,
    service::AppState,
    store::WriteAuth,
};

pub(super) async fn send(
    state: &AppState,
    profile: &IntegrationProfile,
    config: &ChannelConfig,
    auth: &WriteAuth<'_>,
    request: &v1::SendTestNotificationRequest,
    preview: &v1::NotificationPreview,
) -> Result<v1::IntegrationResult, ApiError> {
    let target = profile.smtp_target(&request.target)?;
    let mut record = new_result(
        state,
        profile.provider,
        "SEND",
        "测试邮箱 ***".to_owned(),
        config,
    )?;
    if let Some(previous) =
        super::reserve_send(state, config, auth, request, &target, &mut record).await?
    {
        return Ok(previous);
    }
    let email = Rendered {
        subject: preview.subject.as_deref(),
        text: preview.text.as_deref(),
        html: preview.html.as_deref(),
    };
    let outcome = state
        .integrations
        .send_smtp(profile, &target, &email, &record.id)
        .await;
    let unavailable = matches!(outcome, Err(SmtpError::Unavailable));
    (record.status, record.reason) = match outcome {
        Ok(()) => (ResultStatus::Accepted, None),
        Err(SmtpError::Rejected) => (ResultStatus::Failed, Some("provider_rejected".to_owned())),
        Err(SmtpError::InvalidMessage) => {
            (ResultStatus::Failed, Some("invalid_message".to_owned()))
        }
        Err(SmtpError::Unavailable) => (
            ResultStatus::Pending,
            Some("provider_unavailable".to_owned()),
        ),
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

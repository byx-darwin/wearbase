//! Test-only providers, their configuration targets, and result records.

use std::{collections::HashMap, sync::LazyLock};

use regex::Regex;

use super::{ApiError, BusinessCode, FieldError, Permission, step_up::StepUpAction};
use crate::proto::admin::v1::{IntegrationProvider, IntegrationTemplate, NotificationPreview};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum IntegrationFamily {
    Storage,
    Notification,
}

impl IntegrationFamily {
    pub(crate) fn config_permission(self) -> Permission {
        match self {
            Self::Storage => Permission::StorageConfigure,
            Self::Notification => Permission::NotificationConfigure,
        }
    }

    pub(crate) fn test_permission(self) -> Permission {
        match self {
            Self::Storage => Permission::StorageTest,
            Self::Notification => Permission::NotificationTest,
        }
    }

    pub(crate) fn read_permission(self) -> Permission {
        match self {
            Self::Storage => Permission::StorageRead,
            Self::Notification => Permission::NotificationRead,
        }
    }

    pub(crate) fn code(self) -> &'static str {
        match self {
            Self::Storage => "storage",
            Self::Notification => "notification",
        }
    }

    pub(crate) fn provider(self, raw: i32) -> Result<IntegrationProvider, ApiError> {
        let provider =
            IntegrationProvider::try_from(raw).map_err(|_| invalid("provider", "invalid"))?;
        if provider.family() != Some(self) {
            return Err(invalid("provider", "invalid"));
        }
        Ok(provider)
    }
}

impl IntegrationProvider {
    pub(crate) fn family(self) -> Option<IntegrationFamily> {
        match self {
            Self::Oss | Self::Cos => Some(IntegrationFamily::Storage),
            Self::AwsSms | Self::AmazonSes => Some(IntegrationFamily::Notification),
            Self::Unspecified => None,
        }
    }

    pub(crate) fn step_up(self) -> Option<StepUpAction> {
        match self {
            Self::Oss => Some(StepUpAction::SetOssConfig),
            Self::Cos => Some(StepUpAction::SetCosConfig),
            Self::AwsSms => Some(StepUpAction::SetAwsSmsConfig),
            Self::AmazonSes => Some(StepUpAction::SetAmazonSesConfig),
            Self::Unspecified => None,
        }
    }
}

#[derive(Debug, Clone, Copy)]
pub(crate) struct IntegrationChange<'a> {
    pub(crate) provider: IntegrationProvider,
    pub(crate) action: StepUpAction,
    pub(crate) credential_ref: &'a str,
    pub(crate) revision: i64,
}

impl<'a> IntegrationChange<'a> {
    pub(crate) fn new(raw: i32, credential_ref: &'a str, revision: i64) -> Result<Self, ApiError> {
        let provider =
            IntegrationProvider::try_from(raw).map_err(|_| invalid("provider", "invalid"))?;
        let action = provider
            .step_up()
            .ok_or_else(|| invalid("provider", "invalid"))?;
        if !is_identifier(credential_ref, 48) {
            return Err(invalid("credentialRef", "invalid"));
        }
        if revision < 0 {
            return Err(invalid("expectedRevision", "invalid"));
        }
        Ok(Self {
            provider,
            action,
            credential_ref,
            revision,
        })
    }

    pub(crate) fn next_revision(self, current: i64) -> Result<i64, ApiError> {
        if current != self.revision {
            return Err(ApiError::new(BusinessCode::RevisionConflict));
        }
        current.checked_add(1).ok_or_else(ApiError::internal)
    }
}

#[derive(Debug, Default, Clone)]
pub(crate) struct ChannelConfig {
    pub(crate) credential_ref: String,
    pub(crate) revision: i64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ResultStatus {
    Pending,
    Succeeded,
    Failed,
}

impl ResultStatus {
    pub(crate) fn code(self) -> &'static str {
        match self {
            Self::Pending => "PENDING",
            Self::Succeeded => "SUCCEEDED",
            Self::Failed => "FAILED",
        }
    }

    pub(crate) fn from_code(value: &str) -> Result<Self, ApiError> {
        match value {
            "PENDING" => Ok(Self::Pending),
            "SUCCEEDED" => Ok(Self::Succeeded),
            "FAILED" => Ok(Self::Failed),
            _ => Err(ApiError::new(BusinessCode::ServiceUnavailable)),
        }
    }
}

#[derive(Debug, Clone)]
pub(crate) struct TestResult {
    pub(crate) id: String,
    pub(crate) provider: IntegrationProvider,
    pub(crate) operation: String,
    pub(crate) status: ResultStatus,
    pub(crate) target: String,
    pub(crate) reason: Option<String>,
    pub(crate) occurred_at: i64,
    pub(crate) credential_ref: String,
    pub(crate) message_id: Option<String>,
}

pub(crate) fn invalid(field: &'static str, reason: &'static str) -> ApiError {
    ApiError::invalid_field(vec![FieldError { field, reason }])
}

pub(crate) fn is_identifier(value: &str, maximum: usize) -> bool {
    !value.is_empty()
        && value.len() <= maximum
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_')
}

static VARIABLE: LazyLock<Option<Regex>> =
    LazyLock::new(|| Regex::new(r"\{\{([A-Za-z_][A-Za-z_0-9]*)\}\}").ok());

pub(crate) fn validate_template(template: &IntegrationTemplate) -> Result<(), ApiError> {
    let provider = IntegrationFamily::Notification.provider(template.provider)?;
    if !is_identifier(&template.template_id, 64) {
        return Err(invalid("templateId", "invalid"));
    }
    match provider {
        IntegrationProvider::AwsSms
            if template.subject.is_some()
                || template.html.is_some()
                || template.text.as_ref().is_none_or(String::is_empty) =>
        {
            return Err(invalid("text", "sms_text_required"));
        }
        IntegrationProvider::AmazonSes
            if template
                .subject
                .as_ref()
                .is_none_or(|value| value.is_empty() || value.contains(['\r', '\n']))
                || (template.text.as_ref().is_none_or(String::is_empty)
                    && template.html.as_ref().is_none_or(String::is_empty)) =>
        {
            return Err(invalid("template", "email_subject_and_body_required"));
        }
        _ => {}
    }
    if template.variables.len() > 32
        || template
            .variables
            .iter()
            .any(|value| !is_identifier(value, 48))
    {
        return Err(invalid("variables", "invalid"));
    }
    let variables: HashMap<String, String> = template
        .variables
        .iter()
        .map(|key| (key.clone(), String::new()))
        .collect();
    if variables.len() != template.variables.len() {
        return Err(invalid("variables", "duplicate"));
    }
    render_template(template, &variables).map(|_| ())
}

pub(crate) fn render_template(
    template: &IntegrationTemplate,
    values: &HashMap<String, String>,
) -> Result<NotificationPreview, ApiError> {
    if values.len() != template.variables.len()
        || template
            .variables
            .iter()
            .any(|name| values.get(name).is_none_or(|value| value.len() > 1024))
    {
        return Err(invalid("variables", "invalid_or_missing"));
    }
    let text_limit = if template.provider == i32::from(IntegrationProvider::AwsSms) {
        1600
    } else {
        16_384
    };
    let subject = render_part(template.subject.as_deref(), values, 256, false)?;
    if subject
        .as_ref()
        .is_some_and(|value| value.contains(['\r', '\n']))
    {
        return Err(invalid("subject", "invalid"));
    }
    Ok(NotificationPreview {
        subject,
        text: render_part(template.text.as_deref(), values, text_limit, false)?,
        html: render_part(template.html.as_deref(), values, 32_768, true)?,
    })
}

fn render_part(
    input: Option<&str>,
    values: &HashMap<String, String>,
    limit: usize,
    html: bool,
) -> Result<Option<String>, ApiError> {
    let Some(input) = input else { return Ok(None) };
    if input.len() > limit {
        return Err(invalid("template", "too_large"));
    }
    let matcher = VARIABLE.as_ref().ok_or_else(ApiError::internal)?;
    let mut output = String::new();
    let mut end = 0;
    for capture in matcher.captures_iter(input) {
        let found = capture.get(0).ok_or_else(ApiError::internal)?;
        let literal = &input[end..found.start()];
        if literal.contains("{{") {
            return Err(invalid("template", "invalid_placeholder"));
        }
        output.push_str(literal);
        let value = values
            .get(&capture[1])
            .ok_or_else(|| invalid("variables", "undeclared"))?;
        if html {
            quote_html(&mut output, value);
        } else {
            output.push_str(value);
        }
        if output.len() > limit {
            return Err(invalid("template", "too_large"));
        }
        end = found.end();
    }
    if input[end..].contains("{{") {
        return Err(invalid("template", "invalid_placeholder"));
    }
    output.push_str(&input[end..]);
    if output.len() > limit {
        return Err(invalid("template", "too_large"));
    }
    Ok(Some(output))
}

fn quote_html(output: &mut String, text: &str) {
    for character in text.chars() {
        match character {
            '&' => output.push_str("&amp;"),
            '<' => output.push_str("&lt;"),
            '>' => output.push_str("&gt;"),
            '"' => output.push_str("&quot;"),
            '\'' => output.push_str("&#39;"),
            _ => output.push(character),
        }
    }
}

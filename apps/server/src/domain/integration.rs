//! Test-only providers, their configuration targets, and result records.

pub(crate) mod send;
pub(crate) mod sms_scene;
pub(crate) mod sms_test;
pub(crate) mod topology;

use std::{
    collections::{HashMap, HashSet},
    sync::LazyLock,
};

use prost::Message;
use regex::Regex;
use secrecy::zeroize::Zeroizing;
use sha2::{Digest, Sha256};

use super::{ApiError, BusinessCode, FieldError, Permission, step_up::StepUpAction};
use crate::proto::admin::v1::{
    IntegrationProvider, IntegrationTemplate, NotificationPreview, SmtpConnectionInput,
    StorageConnectionInput,
};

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
            Self::AwsSms | Self::AmazonSes | Self::AliyunSms | Self::TencentSms | Self::Smtp => {
                Some(IntegrationFamily::Notification)
            }
            Self::Unspecified => None,
        }
    }

    pub(crate) fn is_domestic_sms(self) -> bool {
        matches!(self, Self::AliyunSms | Self::TencentSms)
    }

    pub(crate) fn step_up(self) -> Option<StepUpAction> {
        match self {
            Self::Oss => Some(StepUpAction::SetOssConfig),
            Self::Cos => Some(StepUpAction::SetCosConfig),
            Self::AwsSms => Some(StepUpAction::SetAwsSmsConfig),
            Self::AmazonSes => Some(StepUpAction::SetAmazonSesConfig),
            Self::AliyunSms => Some(StepUpAction::SetAliyunSmsConfig),
            Self::TencentSms => Some(StepUpAction::SetTencentSmsConfig),
            Self::Smtp => Some(StepUpAction::SetSmtpConfig),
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
    pub(crate) connection_digest: Option<[u8; 32]>,
}

#[derive(Clone, Copy)]
pub(crate) enum ManagedConnection<'a> {
    Storage(&'a StorageConnectionInput),
    Smtp(&'a SmtpConnectionInput),
}

impl<'a> ManagedConnection<'a> {
    pub(crate) fn from_inputs(
        storage: Option<&'a StorageConnectionInput>,
        smtp: Option<&'a SmtpConnectionInput>,
    ) -> Result<Option<Self>, ApiError> {
        match (storage, smtp) {
            (None, None) => Ok(None),
            (Some(input), None) => Ok(Some(Self::Storage(input))),
            (None, Some(input)) => Ok(Some(Self::Smtp(input))),
            (Some(_), Some(_)) => Err(invalid("smtpConnection", "conflicting_connection")),
        }
    }

    pub(crate) fn has_credentials(self) -> bool {
        match self {
            Self::Storage(input) => input.credentials.is_some(),
            Self::Smtp(input) => input.credentials.is_some(),
        }
    }
}

impl<'a> IntegrationChange<'a> {
    pub(crate) fn new(
        raw: i32,
        credential_ref: &'a str,
        revision: i64,
        connection: Option<ManagedConnection<'_>>,
    ) -> Result<Self, ApiError> {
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
            connection_digest: connection.map(|input| {
                let encoded = Zeroizing::new(match input {
                    ManagedConnection::Storage(input) => input.encode_to_vec(),
                    ManagedConnection::Smtp(input) => input.encode_to_vec(),
                });
                Sha256::digest(encoded.as_slice()).into()
            }),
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
    pub(crate) managed_ciphertext: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ResultStatus {
    Pending,
    Accepted,
    Succeeded,
    Failed,
}

impl ResultStatus {
    pub(crate) fn code(self) -> &'static str {
        match self {
            Self::Pending => "PENDING",
            Self::Accepted => "ACCEPTED",
            Self::Succeeded => "SUCCEEDED",
            Self::Failed => "FAILED",
        }
    }

    pub(crate) fn from_code(value: &str) -> Result<Self, ApiError> {
        match value {
            "PENDING" => Ok(Self::Pending),
            "ACCEPTED" => Ok(Self::Accepted),
            "SUCCEEDED" => Ok(Self::Succeeded),
            "FAILED" => Ok(Self::Failed),
            _ => Err(ApiError::new(BusinessCode::ServiceUnavailable)),
        }
    }
}

#[derive(Debug, Clone)]
pub(crate) struct TestResult {
    pub(crate) send: Option<send::Binding>,
    pub(crate) id: String,
    pub(crate) provider: IntegrationProvider,
    pub(crate) operation: String,
    pub(crate) status: ResultStatus,
    pub(crate) target: String,
    pub(crate) reason: Option<String>,
    pub(crate) occurred_at: i64,
    pub(crate) credential_ref: String,
    pub(crate) message_id: Option<String>,
    pub(crate) sms_target_ciphertext: Option<String>,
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

static VARIABLE: LazyLock<Option<Regex>> = LazyLock::new(|| Regex::new(r"\{\{([^{}]*)\}\}").ok());

fn is_variable_name(value: &str) -> bool {
    let [first, rest @ ..] = value.as_bytes() else {
        return false;
    };
    value.len() <= 48
        && (first.is_ascii_alphabetic() || *first == b'_')
        && rest
            .iter()
            .all(|byte| byte.is_ascii_alphanumeric() || *byte == b'_')
}

pub(crate) fn validate_template(template: &IntegrationTemplate) -> Result<(), ApiError> {
    let provider = IntegrationFamily::Notification.provider(template.provider)?;
    if !is_identifier(&template.template_id, 64) {
        return Err(invalid("templateId", "invalid"));
    }
    match provider {
        IntegrationProvider::AwsSms
        | IntegrationProvider::AliyunSms
        | IntegrationProvider::TencentSms
            if template.subject.is_some()
                || template.html.is_some()
                || template.text.as_ref().is_none_or(String::is_empty) =>
        {
            return Err(invalid("text", "sms_text_required"));
        }
        IntegrationProvider::AmazonSes | IntegrationProvider::Smtp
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
    if !valid_provider_template_id(provider, template.provider_template_id.as_deref()) {
        return Err(invalid("providerTemplateId", "invalid_for_channel"));
    }
    validate_variable_declarations(&template.variables)?;
    let variables: HashMap<String, String> = template
        .variables
        .iter()
        .map(|key| (key.clone(), String::new()))
        .collect();
    render_content(template, &variables).map(|_| ())
}

fn valid_provider_template_id(provider: IntegrationProvider, id: Option<&str>) -> bool {
    let digits = |value: &str| {
        (1..=24).contains(&value.len()) && value.bytes().all(|byte| byte.is_ascii_digit())
    };
    match provider {
        IntegrationProvider::AliyunSms => id
            .and_then(|value| value.strip_prefix("SMS_"))
            .is_some_and(digits),
        IntegrationProvider::TencentSms => id.is_some_and(digits),
        _ => id.is_none(),
    }
}

fn validate_variable_declarations(names: &[String]) -> Result<(), ApiError> {
    if names.len() > 32 || names.iter().any(|name| !is_variable_name(name)) {
        return Err(invalid("variables", "invalid"));
    }
    let mut unique = HashSet::with_capacity(names.len());
    if names.iter().any(|name| !unique.insert(name)) {
        return Err(invalid("variables", "duplicate"));
    }
    Ok(())
}

pub(crate) fn render_template(
    template: &IntegrationTemplate,
    values: &HashMap<String, String>,
) -> Result<NotificationPreview, ApiError> {
    validate_variable_declarations(&template.variables)?;
    if values.len() != template.variables.len()
        || template
            .variables
            .iter()
            .any(|name| values.get(name).is_none_or(|value| value.len() > 1024))
    {
        return Err(invalid("variables", "invalid_or_missing"));
    }
    render_content(template, values)
}

fn render_content(
    template: &IntegrationTemplate,
    values: &HashMap<String, String>,
) -> Result<NotificationPreview, ApiError> {
    let text_limit = if IntegrationProvider::try_from(template.provider)
        .is_ok_and(|provider| provider == IntegrationProvider::AwsSms || provider.is_domestic_sms())
    {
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
    if html {
        validate_html_placeholder_contexts(input)?;
    }
    let matcher = VARIABLE.as_ref().ok_or_else(ApiError::internal)?;
    let mut output = String::new();
    let mut end = 0;
    for capture in matcher.captures_iter(input) {
        let found = capture.get(0).ok_or_else(ApiError::internal)?;
        let literal = &input[end..found.start()];
        let name = &capture[1];
        if literal.contains("{{") || !is_variable_name(name) {
            return Err(invalid("template", "invalid_placeholder"));
        }
        output.push_str(literal);
        let value = values
            .get(name)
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

// Only recognize markup whose end can be determined without browser error recovery.
static HTML_TAG: LazyLock<Option<Regex>> = LazyLock::new(|| {
    Regex::new(concat!(
        r#"\A<(/?)([A-Za-z][A-Za-z0-9:_-]*)"#,
        r#"(?:[ \t\r\n\x0c]+[A-Za-z_:][-A-Za-z0-9_.:]*(?:[ \t\r\n\x0c]*=[ \t\r\n\x0c]*"#,
        r#"(?:"[^"]*"|'[^']*'|[^\x00 \t\r\n\x0c"'=<>\x60]+))?)*[ \t\r\n\x0c]*/?>"#,
    ))
    .ok()
});

static HTML_DOCTYPE: LazyLock<Option<Regex>> = LazyLock::new(|| {
    Regex::new(concat!(
        r#"(?i)\A<!doctype[ \t\r\n\x0c]+html"#,
        r#"(?:[ \t\r\n\x0c]+(?:public|system)(?:[ \t\r\n\x0c]+(?:"[^"<]*"|'[^'<]*')){1,2})?"#,
        r#"[ \t\r\n\x0c]*>"#,
    ))
    .ok()
});

fn validate_html_placeholder_contexts(html: &str) -> Result<(), ApiError> {
    let Some(last_placeholder) = html.rfind("{{") else {
        return Ok(());
    };
    let mut end = 0;
    while let Some(markup_offset) = html[end..last_placeholder].find('<') {
        let start = end + markup_offset;
        let error = || invalid("html", "invalid_placeholder_context");
        end = start + html_markup_length(&html[start..]).ok_or_else(error)?;
        if end > last_placeholder || html[start..end].contains("{{") {
            return Err(error());
        }
    }
    Ok(())
}

fn html_markup_length(html: &str) -> Option<usize> {
    if let Some(rest) = html.strip_prefix("<!--") {
        let (comment, _) = rest.split_once("-->")?;
        if rest.starts_with('>') || rest.starts_with("->") || comment.contains("--!>") {
            return None;
        }
        return Some(4 + comment.len() + 3);
    }
    if let Some(declaration) = HTML_DOCTYPE.as_ref()?.find(html) {
        return Some(declaration.end());
    }
    let Some(tag) = HTML_TAG.as_ref()?.captures(html) else {
        let suffix = &html[1..];
        let ambiguous = suffix.starts_with(['!', '?', '/'])
            || suffix.starts_with("{{")
            || suffix
                .as_bytes()
                .first()
                .is_some_and(u8::is_ascii_alphabetic);
        return (!ambiguous).then_some(1);
    };
    let length = tag.get(0)?.end();
    let name = tag.get(2)?;
    if tag.get(1)?.as_str() == "/" {
        let tail = &html[name.end()..length - 1];
        return tail.bytes().all(html_space).then_some(length);
    }
    let name = name.as_str().to_ascii_lowercase();
    match name.as_str() {
        // These elements can change how a parser interprets later markup.
        "plaintext" | "noscript" | "select" | "frameset" | "svg" | "math" => None,
        "script" | "style" | "textarea" | "title" | "iframe" | "xmp" | "noembed" | "noframes" => {
            let end = raw_html_length(&html[length..], &name)?;
            Some(length + end)
        }
        _ => Some(length),
    }
}

fn raw_html_length(html: &str, name: &str) -> Option<usize> {
    for (start, _) in html.match_indices("</") {
        let suffix = &html[start + 2..];
        let Some(tag_name) = suffix.get(..name.len()) else {
            continue;
        };
        if !tag_name.eq_ignore_ascii_case(name) {
            continue;
        }
        let tail = &suffix[name.len()..];
        if !tail
            .as_bytes()
            .first()
            .is_some_and(|byte| html_space(*byte) || matches!(byte, b'/' | b'>'))
        {
            continue;
        }
        // Script double-escaped text can keep the HTML tokenizer inside a script after
        // an apparent closing tag. Refuse that syntax in templates with later placeholders.
        if name == "script" && html[..start].contains("<!--") {
            return None;
        }
        let end = tail
            .as_bytes()
            .iter()
            .take_while(|byte| html_space(**byte))
            .count();
        return tail[end..]
            .starts_with('>')
            .then_some(start + 2 + name.len() + end + 1);
    }
    None
}

fn html_space(byte: u8) -> bool {
    matches!(byte, b' ' | b'\t' | b'\n' | b'\r' | 0x0c)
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

#[cfg(test)]
mod tests;

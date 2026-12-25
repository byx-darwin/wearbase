//! Safe template rendering, delivery identity and SMS validation.

pub(crate) mod send;
pub(crate) mod sms_scene;
pub(crate) mod sms_test;
use std::{
    collections::{HashMap, HashSet},
    sync::LazyLock,
};

use regex::Regex;

use crate::{
    domain::{ApiError, invalid},
    proto::admin::v1::{IntegrationProvider, IntegrationTemplate, NotificationPreview},
    shared::integration::{IntegrationFamily, is_identifier},
};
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

//! MIME message encoding for the SMTP transport.

use std::fmt::Write as _;

use data_encoding::BASE64;
use time::{OffsetDateTime, format_description::well_known::Rfc2822};

use super::{SmtpConnection, SmtpError, valid_address};
use crate::integrations::aws_sandbox::{Rendered, valid_record_id};

pub(super) fn encode_message(
    connection: &SmtpConnection<'_>,
    target: &str,
    rendered: &Rendered<'_>,
    record_id: &str,
) -> Result<String, SmtpError> {
    let subject = rendered
        .subject
        .filter(|subject| valid_header(subject))
        .ok_or(SmtpError::InvalidMessage)?;
    if !valid_address(connection.sender)
        || !valid_address(target)
        || !valid_record_id(record_id)
        || !connection.sender_name.is_none_or(valid_header)
        || rendered.text.is_some_and(|body| body.len() > 16_384)
        || rendered.html.is_some_and(|body| body.len() > 32_768)
    {
        return Err(SmtpError::InvalidMessage);
    }
    let Some((_, domain)) = connection.sender.split_once('@') else {
        return Err(SmtpError::InvalidMessage);
    };
    let date = OffsetDateTime::now_utc()
        .format(&Rfc2822)
        .map_err(|_| SmtpError::Unavailable)?;
    let mut output = format!("Date: {date}\r\nMessage-ID: <{record_id}@{domain}>\r\nFrom:");
    if let Some(name) = connection.sender_name {
        encoded_words(&mut output, name);
    }
    let _ = write!(
        output,
        " <{}>\r\nTo: <{target}>\r\nSubject:",
        connection.sender
    );
    encoded_words(&mut output, subject);
    output.push_str("\r\nMIME-Version: 1.0\r\n");
    let text = rendered.text.filter(|value| !value.is_empty());
    let html = rendered.html.filter(|value| !value.is_empty());
    match (text, html) {
        (Some(text), Some(html)) => {
            let boundary = format!("wearbase_{record_id}");
            let _ = write!(
                output,
                "Content-Type: multipart/alternative;\r\n \
                 boundary=\"{boundary}\"\r\n\r\n--{boundary}\r\n"
            );
            content(&mut output, "text/plain", text);
            let _ = write!(output, "--{boundary}\r\n");
            content(&mut output, "text/html", html);
            let _ = write!(output, "--{boundary}--\r\n");
        }
        (Some(text), None) => content(&mut output, "text/plain", text),
        (None, Some(html)) => content(&mut output, "text/html", html),
        (None, None) => return Err(SmtpError::InvalidMessage),
    }
    Ok(output)
}

fn valid_header(value: &str) -> bool {
    !value.is_empty() && value.len() <= 256 && !value.chars().any(char::is_control)
}

fn encoded_words(output: &mut String, mut value: &str) {
    output.push(' ');
    while !value.is_empty() {
        // Limit each encoded word and fold only between complete UTF-8 characters.
        let length = value.floor_char_boundary(value.len().min(42));
        let (word, rest) = value.split_at(length);
        output.push_str("=?UTF-8?B?");
        output.push_str(&BASE64.encode(word.as_bytes()));
        output.push_str("?=");
        value = rest;
        if !value.is_empty() {
            output.push_str("\r\n ");
        }
    }
}

fn content(output: &mut String, content_type: &str, value: &str) {
    let _ = write!(
        output,
        "Content-Type: {content_type}; charset=UTF-8\r\nContent-Transfer-Encoding: base64\r\n\r\n"
    );
    // MIME text uses CRLF. Base64 keeps every part clear of SMTP's dot terminator.
    let canonical = value
        .replace("\r\n", "\n")
        .replace('\r', "\n")
        .replace('\n', "\r\n");
    for chunk in canonical.as_bytes().chunks(57) {
        output.push_str(&BASE64.encode(chunk));
        output.push_str("\r\n");
    }
}

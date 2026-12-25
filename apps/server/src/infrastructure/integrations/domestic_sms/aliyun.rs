//! Alibaba Cloud mainland SMS request signing and receipt lookup.

use std::{collections::BTreeMap, fmt::Write};

use hmac::{Hmac, KeyInit, Mac};
use reqwest::{
    Client, Method, Request, StatusCode, Url,
    header::{AUTHORIZATION, HeaderName, HeaderValue},
};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use time::{OffsetDateTime, UtcOffset, format_description::well_known::Rfc3339};

use super::{SmsConnection, SmsError, SmsOutcome};
use crate::shared::random::random_hex;

const HOST: &str = "dysmsapi.aliyuncs.com";
const ALGORITHM: &str = "ACS3-HMAC-SHA256";
const API_VERSION: &str = "2017-05-25";
const MAX_RESPONSE_BYTES: usize = 64 * 1024;
const MAX_BIZ_ID_BYTES: usize = 256;

/// Submits a single mainland SMS and returns Alibaba Cloud's sending receipt ID.
///
/// # Errors
///
/// Returns a rejection or provider unavailability without retaining response details.
pub(super) async fn send(
    client: &Client,
    connection: &SmsConnection<'_>,
    target: &str,
    template_id: &str,
    variables: &[(String, String)],
    record_id: &str,
    now: OffsetDateTime,
) -> Result<String, SmsError> {
    let query = send_query(connection, target, template_id, variables, record_id)?;
    let (status, response) = call(client, connection, "SendSms", &query, now).await?;
    submission_id(status, &response)
}

/// Looks up a terminal receipt by the original SMS number, submission date and `BizId`.
///
/// # Errors
///
/// Returns a rejection or provider unavailability without retaining response details.
pub(super) async fn receipt(
    client: &Client,
    connection: &SmsConnection<'_>,
    target: &str,
    message_id: &str,
    occurred_at: OffsetDateTime,
    now: OffsetDateTime,
) -> Result<Option<SmsOutcome>, SmsError> {
    let Some(query) = receipt_query(target, message_id, occurred_at, now)? else {
        return Ok(None);
    };
    let (status, response) = call(client, connection, "QuerySendDetails", &query, now).await?;
    receipt_status(status, &response)
}

fn send_query(
    connection: &SmsConnection<'_>,
    target: &str,
    template_id: &str,
    variables: &[(String, String)],
    record_id: &str,
) -> Result<String, SmsError> {
    let number = mainland_number(target)?;
    let template_params = variables
        .iter()
        .map(|(key, value)| (key, value))
        .collect::<BTreeMap<_, _>>();
    if template_params.len() != variables.len() {
        return Err(SmsError::Rejected);
    }
    let mut parameters = vec![
        ("OutId", record_id),
        ("PhoneNumbers", number),
        ("SignName", connection.sign_name),
        ("TemplateCode", template_id),
    ];
    let template_json;
    if !template_params.is_empty() {
        template_json = serde_json::to_string(&template_params).map_err(|_| SmsError::Rejected)?;
        parameters.push(("TemplateParam", &template_json));
    }
    Ok(canonical_query(&mut parameters))
}

fn receipt_query(
    target: &str,
    message_id: &str,
    occurred_at: OffsetDateTime,
    now: OffsetDateTime,
) -> Result<Option<String>, SmsError> {
    let number = mainland_number(target)?;
    if !is_biz_id(message_id) {
        return Err(SmsError::Rejected);
    }
    let offset = UtcOffset::from_hms(8, 0, 0).map_err(|_| SmsError::Unavailable)?;
    let sent_on = occurred_at
        .checked_to_offset(offset)
        .ok_or(SmsError::Unavailable)?
        .date();
    let today = now
        .checked_to_offset(offset)
        .ok_or(SmsError::Unavailable)?
        .date();
    if !(0..30).contains(&(today - sent_on).whole_days()) {
        return Ok(None);
    }
    let date = format!(
        "{:04}{:02}{:02}",
        sent_on.year(),
        u8::from(sent_on.month()),
        sent_on.day()
    );
    Ok(Some(canonical_query(&mut [
        ("BizId", message_id),
        ("CurrentPage", "1"),
        ("PageSize", "1"),
        ("PhoneNumber", number),
        ("SendDate", &date),
    ])))
}

fn mainland_number(target: &str) -> Result<&str, SmsError> {
    target
        .strip_prefix("+86")
        .filter(|number| {
            number.len() == 11
                && number.starts_with('1')
                && number.bytes().all(|byte| byte.is_ascii_digit())
        })
        .ok_or(SmsError::Rejected)
}

fn is_biz_id(value: &str) -> bool {
    (1..=MAX_BIZ_ID_BYTES).contains(&value.len())
        && value.bytes().all(|byte| byte.is_ascii_graphic())
}

fn canonical_query(parameters: &mut [(&str, &str)]) -> String {
    parameters.sort_unstable_by_key(|(name, _)| *name);
    let mut result = String::new();
    for (name, value) in parameters {
        if !result.is_empty() {
            result.push('&');
        }
        percent_encode(name, &mut result);
        result.push('=');
        percent_encode(value, &mut result);
    }
    result
}

fn percent_encode(value: &str, encoded: &mut String) {
    for byte in value.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~') {
            encoded.push(char::from(byte));
        } else {
            let _ = write!(encoded, "%{byte:02X}");
        }
    }
}

fn signed_request(
    connection: &SmsConnection<'_>,
    action: &'static str,
    query: &str,
    now: OffsetDateTime,
    nonce: &str,
) -> Result<Request, SmsError> {
    let timestamp = now
        .checked_to_offset(UtcOffset::UTC)
        .ok_or(SmsError::Unavailable)?
        .replace_nanosecond(0)
        .map_err(|_| SmsError::Unavailable)?
        .format(&Rfc3339)
        .map_err(|_| SmsError::Unavailable)?;
    let body_hash = hex::encode(Sha256::digest([]));
    let mut headers = BTreeMap::from([
        ("host", HOST),
        ("x-acs-action", action),
        ("x-acs-content-sha256", body_hash.as_str()),
        ("x-acs-date", timestamp.as_str()),
        ("x-acs-signature-nonce", nonce),
        ("x-acs-version", API_VERSION),
    ]);
    if let Some(token) = connection.session_token {
        headers.insert("x-acs-security-token", token);
    }
    let mut canonical_headers = String::new();
    for (&name, &value) in &headers {
        canonical_headers.push_str(name);
        canonical_headers.push(':');
        canonical_headers.push_str(value.trim());
        canonical_headers.push('\n');
    }
    let signed_headers = headers.keys().copied().collect::<Vec<_>>().join(";");
    let canonical = format!("POST\n/\n{query}\n{canonical_headers}\n{signed_headers}\n{body_hash}");
    let canonical_hash = hex::encode(Sha256::digest(canonical.as_bytes()));
    let string_to_sign = format!("{ALGORITHM}\n{canonical_hash}");
    let mut mac = Hmac::<Sha256>::new_from_slice(connection.secret_access_key.as_bytes())
        .map_err(|_| SmsError::Rejected)?;
    mac.update(string_to_sign.as_bytes());
    let signature = hex::encode(mac.finalize().into_bytes());
    let credential = connection.access_key_id;
    let authorization = format!(
        "{ALGORITHM} Credential={credential},SignedHeaders={signed_headers},Signature={signature}"
    );
    let url = Url::parse(&format!("https://{HOST}/?{query}")).map_err(|_| SmsError::Unavailable)?;
    let mut request = Request::new(Method::POST, url);
    for (name, value) in headers {
        let mut value = HeaderValue::from_str(value).map_err(|_| SmsError::Rejected)?;
        value.set_sensitive(name == "x-acs-security-token");
        request
            .headers_mut()
            .insert(HeaderName::from_static(name), value);
    }
    let mut authorization =
        HeaderValue::from_str(&authorization).map_err(|_| SmsError::Rejected)?;
    authorization.set_sensitive(true);
    request.headers_mut().insert(AUTHORIZATION, authorization);
    Ok(request)
}

async fn call(
    client: &Client,
    connection: &SmsConnection<'_>,
    action: &'static str,
    query: &str,
    now: OffsetDateTime,
) -> Result<(StatusCode, Vec<u8>), SmsError> {
    let nonce = random_hex(16).map_err(|_| SmsError::Unavailable)?;
    let request = signed_request(connection, action, query, now, &nonce)?;
    let mut response = client
        .execute(request)
        .await
        .map_err(|_| SmsError::Unavailable)?;
    let status = response.status();
    validate_http_status(status)?;
    if response
        .content_length()
        .is_some_and(|length| length > MAX_RESPONSE_BYTES as u64)
    {
        return Err(SmsError::Unavailable);
    }
    let mut body = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| SmsError::Unavailable)? {
        if chunk.len() > MAX_RESPONSE_BYTES - body.len() {
            return Err(SmsError::Unavailable);
        }
        body.extend_from_slice(&chunk);
    }
    Ok((status, body))
}

fn validate_http_status(status: StatusCode) -> Result<(), SmsError> {
    if matches!(
        status,
        StatusCode::REQUEST_TIMEOUT | StatusCode::TOO_MANY_REQUESTS
    ) || (!status.is_success() && !status.is_client_error())
    {
        return Err(SmsError::Unavailable);
    }
    Ok(())
}

#[derive(Debug, Deserialize)]
struct AliyunResponse {
    #[serde(rename = "Code")]
    code: String,
    #[serde(rename = "BizId")]
    biz_id: Option<String>,
    #[serde(rename = "TotalCount")]
    total_count: Option<String>,
    #[serde(rename = "SmsSendDetailDTOs")]
    details: Option<ReceiptDetails>,
}

#[derive(Debug, Deserialize)]
struct ReceiptDetails {
    #[serde(rename = "SmsSendDetailDTO", default)]
    entries: Vec<ReceiptDetail>,
}

#[derive(Debug, Deserialize)]
struct ReceiptDetail {
    #[serde(rename = "SendStatus")]
    send_status: u8,
}

fn parse_response(status: StatusCode, body: &[u8]) -> Result<AliyunResponse, SmsError> {
    validate_http_status(status)?;
    let response: AliyunResponse =
        serde_json::from_slice(body).map_err(|_| SmsError::Unavailable)?;
    match response.code.as_str() {
        "OK" if status.is_success() => Ok(response),
        ""
        | "OK"
        | "Throttling"
        | "isv.BUSINESS_LIMIT_CONTROL"
        | "isv.DAY_LIMIT_CONTROL"
        | "DayLimitControl"
        | "isp.GATEWAY_ERROR"
        | "isp.SYSTEM_ERROR"
        | "InternalError"
        | "ServiceUnavailable" => Err(SmsError::Unavailable),
        code if code.starts_with("Throttling.") => Err(SmsError::Unavailable),
        _ => Err(SmsError::Rejected),
    }
}

fn submission_id(status: StatusCode, body: &[u8]) -> Result<String, SmsError> {
    parse_response(status, body)?
        .biz_id
        .filter(|id| is_biz_id(id))
        .ok_or(SmsError::Unavailable)
}

fn receipt_status(status: StatusCode, body: &[u8]) -> Result<Option<SmsOutcome>, SmsError> {
    let response = parse_response(status, body)?;
    let entries = response
        .details
        .as_ref()
        .map_or(&[][..], |details| details.entries.as_slice());
    match (response.total_count.as_deref(), entries) {
        (Some("0") | None, []) | (Some("1") | None, [ReceiptDetail { send_status: 1 }]) => Ok(None),
        (Some("1") | None, [ReceiptDetail { send_status: 2 }]) => Ok(Some(SmsOutcome::Failed)),
        (Some("1") | None, [ReceiptDetail { send_status: 3 }]) => Ok(Some(SmsOutcome::Succeeded)),
        _ => Err(SmsError::Unavailable),
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::expect_used, reason = "static request and response fixtures")]

    use reqwest::StatusCode;
    use time::{OffsetDateTime, format_description::well_known::Rfc3339};

    use super::{
        super::{SmsConnection, SmsError, SmsOutcome},
        receipt_query, receipt_status, send_query, signed_request, submission_id,
    };

    const TARGET: &str = "+8613900000000";

    fn fixture_connection() -> SmsConnection<'static> {
        SmsConnection {
            region: "cn-hangzhou",
            access_key_id: "fixture-ak",
            secret_access_key: "fixture-key",
            session_token: Some("fixture-sts"),
            sign_name: "测试 +*~",
            sdk_app_id: None,
        }
    }

    fn timestamp(value: &str) -> OffsetDateTime {
        OffsetDateTime::parse(value, &Rfc3339).expect("static timestamp")
    }

    #[test]
    fn test_should_sign_the_exact_mainland_send_request() {
        let connection = fixture_connection();
        let now = timestamp("2026-12-12T00:05:03+08:00");
        let query = send_query(
            &connection,
            TARGET,
            "SMS_123",
            &[("name".into(), "张 三 +*~".into())],
            "record-1",
        )
        .expect("static query");
        let request = signed_request(&connection, "SendSms", &query, now, "fixture-nonce")
            .expect("static signature");
        assert_eq!(request.method().as_str(), "POST");
        assert_eq!(request.url().scheme(), "https");
        assert_eq!(request.url().host_str(), Some("dysmsapi.aliyuncs.com"));
        assert_eq!(request.url().path(), "/");
        assert_eq!(
            request.url().query(),
            Some(concat!(
                "OutId=record-1&PhoneNumbers=13900000000&SignName=%E6%B5%8B%E8%AF%95%20%2B%2A~",
                "&TemplateCode=SMS_123",
                "&TemplateParam=%7B%22name%22%3A%22%E5%BC%A0%20%E4%B8%89%20%2B%2A~%22%7D",
            ))
        );
        let header = |name| request.headers().get(name).expect("signed fixture header");
        assert_eq!(header("x-acs-date"), "2026-12-11T16:05:03Z");
        assert_eq!(header("x-acs-security-token"), "fixture-sts");
        assert!(header("x-acs-security-token").is_sensitive());
        assert!(header("authorization").is_sensitive());
        assert_eq!(
            header("authorization"),
            concat!(
                "ACS3-HMAC-SHA256 Credential=fixture-ak,",
                "SignedHeaders=host;x-acs-action;x-acs-content-sha256;x-acs-date;",
                "x-acs-security-token;x-acs-signature-nonce;x-acs-version,",
                "Signature=ba1e16fb7fd499357d6bc97f1dd5f3b23e7ab79b28b72f385a9d295c83253b67",
            )
        );
    }

    #[test]
    fn test_should_query_the_biz_id_on_the_shanghai_send_date() {
        let occurred_at = timestamp("2026-12-11T16:05:03Z");
        let now = timestamp("2026-12-12T16:00:00Z");
        let query = receipt_query(TARGET, "134523^435", occurred_at, now)
            .expect("static query")
            .expect("date in lookup window");
        assert_eq!(
            query,
            "BizId=134523%5E435&CurrentPage=1&PageSize=1&PhoneNumber=13900000000&SendDate=20261212"
        );
    }

    #[test]
    fn test_should_skip_future_dates_and_dates_outside_the_receipt_window() {
        let now = timestamp("2026-12-11T16:00:00Z");
        for occurred_at in ["2026-11-11T15:59:59Z", "2026-12-12T16:00:00Z"] {
            assert!(matches!(
                receipt_query(TARGET, "134523^435", timestamp(occurred_at), now),
                Ok(None)
            ));
        }
        assert!(matches!(
            receipt_query(TARGET, "134523^435", timestamp("2026-11-12T16:00:00Z"), now),
            Ok(Some(_))
        ));
    }

    #[test]
    fn test_should_reject_non_mainland_numbers_before_signing() {
        assert!(matches!(
            send_query(
                &fixture_connection(),
                "+16505550101",
                "SMS_123",
                &[],
                "record-1"
            ),
            Err(SmsError::Rejected)
        ));
    }

    #[test]
    fn test_should_require_a_provider_biz_id_for_submission_success() {
        let accepted =
            br#"{"Code":"OK","Message":"OK","BizId":"134523^435","RequestId":"fixture-request"}"#;
        assert_eq!(
            submission_id(StatusCode::OK, accepted).expect("accepted fixture"),
            "134523^435"
        );
        for response in [
            br#"{"Code":"OK","RequestId":"fixture-request"}"#.as_slice(),
            br#"{"Code":"OK","BizId":"","RequestId":"fixture-request"}"#,
        ] {
            assert!(matches!(
                submission_id(StatusCode::OK, response),
                Err(SmsError::Unavailable)
            ));
        }
    }

    #[test]
    fn test_should_classify_ali_vendor_throttles_as_unavailable() {
        for (status, body) in [
            (
                StatusCode::BAD_REQUEST,
                br#"{"Code":"isv.BUSINESS_LIMIT_CONTROL"}"#.as_slice(),
            ),
            (StatusCode::OK, br#"{"Code":"isp.GATEWAY_ERROR"}"#),
            (StatusCode::TOO_MANY_REQUESTS, b""),
            (
                StatusCode::BAD_GATEWAY,
                br#"{"Code":"isv.MOBILE_NUMBER_ILLEGAL"}"#,
            ),
        ] {
            assert!(matches!(
                submission_id(status, body),
                Err(SmsError::Unavailable)
            ));
        }
        assert!(matches!(
            submission_id(
                StatusCode::BAD_REQUEST,
                br#"{"Code":"isv.MOBILE_NUMBER_ILLEGAL"}"#
            ),
            Err(SmsError::Rejected)
        ));
    }

    #[test]
    fn test_should_use_actual_send_status_for_final_receipts() {
        let fixture = |status| {
            format!(
                r#"{{"Code":"OK","Message":"OK","RequestId":"fixture-request","TotalCount":"1","SmsSendDetailDTOs":{{"SmsSendDetailDTO":[{{"PhoneNum":"13900000000","SendDate":"2026-12-12 00:05:03","ReceiveDate":"2026-12-12 00:05:10","TemplateCode":"SMS_123","OutId":"record-1","ErrCode":"DELIVERED","Content":"fixture","SendStatus":{status}}}]}}}}"#
            )
        };
        assert!(matches!(
            receipt_status(StatusCode::OK, fixture(1).as_bytes()),
            Ok(None)
        ));
        assert!(matches!(
            receipt_status(StatusCode::OK, fixture(2).as_bytes()),
            Ok(Some(SmsOutcome::Failed))
        ));
        assert!(matches!(
            receipt_status(StatusCode::OK, fixture(3).as_bytes()),
            Ok(Some(SmsOutcome::Succeeded))
        ));
        assert!(matches!(
            receipt_status(StatusCode::OK, fixture(99).as_bytes()),
            Err(SmsError::Unavailable)
        ));
        assert!(matches!(
            receipt_status(
                StatusCode::OK,
                br#"{"Code":"OK","TotalCount":"0","SmsSendDetailDTOs":{"SmsSendDetailDTO":[]}}"#
            ),
            Ok(None)
        ));
    }
}

//! Tencent Cloud mainland SMS API transport.

use std::fmt;

use hmac::{Hmac, KeyInit, Mac};
use reqwest::{
    Client,
    header::{AUTHORIZATION, CONTENT_TYPE, HOST, HeaderMap, HeaderValue},
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use time::{Duration, OffsetDateTime, UtcOffset};

use super::{SmsConnection, SmsError, SmsOutcome};

const TENCENT_HOST: &str = "sms.tencentcloudapi.com";
const ENDPOINT: &str = "https://sms.tencentcloudapi.com/";
const JSON_CONTENT_TYPE: &str = "application/json; charset=utf-8";
const API_VERSION: &str = "2021-01-11";
const ALGORITHM: &str = "TC3-HMAC-SHA256";
const SIGNED_HEADERS: &str = "content-type;host;x-tc-action";
const MAX_RESPONSE_BYTES: usize = 128 * 1024;
const RECEIPT_LIMIT: usize = 100;
const RECEIPT_RETENTION: Duration = Duration::days(7);

#[derive(Serialize)]
#[serde(rename_all = "PascalCase")]
struct SendPayload<'a> {
    phone_number_set: [&'a str; 1],
    sms_sdk_app_id: &'a str,
    sign_name: &'a str,
    template_id: &'a str,
    template_param_set: Vec<&'a str>,
    session_context: &'a str,
}

impl fmt::Debug for SendPayload<'_> {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("SendPayload")
            .finish_non_exhaustive()
    }
}

#[derive(Serialize)]
#[serde(rename_all = "PascalCase")]
struct ReceiptPayload<'a> {
    sms_sdk_app_id: &'a str,
    phone_number: &'a str,
    begin_time: i64,
    offset: usize,
    limit: usize,
    end_time: i64,
}

impl fmt::Debug for ReceiptPayload<'_> {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("ReceiptPayload")
            .finish_non_exhaustive()
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "PascalCase")]
struct Envelope {
    response: ProviderResponse,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "PascalCase")]
struct ProviderResponse {
    error: Option<ProviderError>,
    send_status_set: Option<Vec<SendStatus>>,
    pull_sms_send_status_set: Option<Vec<ReceiptStatus>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct ProviderError {
    code: String,
}

impl fmt::Debug for ProviderError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("ProviderError")
            .finish_non_exhaustive()
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct SendStatus {
    phone_number: String,
    serial_no: String,
    code: String,
}

impl fmt::Debug for SendStatus {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.debug_struct("SendStatus").finish_non_exhaustive()
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct ReceiptStatus {
    phone_number: String,
    serial_no: String,
    report_status: String,
}

impl fmt::Debug for ReceiptStatus {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("ReceiptStatus")
            .finish_non_exhaustive()
    }
}

/// Submits a single domestic SMS and returns the provider's accepted message ID.
pub(super) async fn send(
    client: &Client,
    connection: &SmsConnection<'_>,
    target: &str,
    template_id: &str,
    variables: &[(String, String)],
    record_id: &str,
    now: OffsetDateTime,
) -> Result<String, SmsError> {
    let payload = send_payload(connection, target, template_id, variables, record_id)?;
    let response = invoke(client, connection, "SendSms", now, &payload).await?;
    send_result(&response, target)
}

/// Looks up a carrier report for the given phone and provider message ID.
pub(super) async fn receipt(
    client: &Client,
    connection: &SmsConnection<'_>,
    target: &str,
    message_id: &str,
    occurred_at: OffsetDateTime,
    now: OffsetDateTime,
) -> Result<Option<SmsOutcome>, SmsError> {
    let Some(payload) = receipt_payload(connection, target, occurred_at, now)? else {
        return Ok(None);
    };
    let response = invoke(
        client,
        connection,
        "PullSmsSendStatusByPhoneNumber",
        now,
        &payload,
    )
    .await?;
    receipt_result(&response, target, message_id)
}

fn send_payload<'a>(
    connection: &SmsConnection<'a>,
    target: &'a str,
    template_id: &'a str,
    variables: &'a [(String, String)],
    record_id: &'a str,
) -> Result<SendPayload<'a>, SmsError> {
    if record_id.is_empty() || record_id.len() >= 512 {
        return Err(SmsError::Rejected);
    }
    Ok(SendPayload {
        phone_number_set: [target],
        sms_sdk_app_id: connection.sdk_app_id.ok_or(SmsError::Rejected)?,
        sign_name: connection.sign_name,
        template_id,
        template_param_set: variables.iter().map(|(_, value)| value.as_str()).collect(),
        session_context: record_id,
    })
}

fn receipt_payload<'a>(
    connection: &SmsConnection<'a>,
    target: &'a str,
    occurred_at: OffsetDateTime,
    now: OffsetDateTime,
) -> Result<Option<ReceiptPayload<'a>>, SmsError> {
    let age = now - occurred_at;
    if age.is_negative() || age > RECEIPT_RETENTION {
        return Ok(None);
    }
    Ok(Some(ReceiptPayload {
        sms_sdk_app_id: connection.sdk_app_id.ok_or(SmsError::Rejected)?,
        phone_number: target,
        begin_time: occurred_at.unix_timestamp(),
        offset: 0,
        limit: RECEIPT_LIMIT,
        end_time: now.unix_timestamp(),
    }))
}

async fn invoke(
    client: &Client,
    connection: &SmsConnection<'_>,
    action: &'static str,
    now: OffsetDateTime,
    payload: &impl Serialize,
) -> Result<Vec<u8>, SmsError> {
    let body = serde_json::to_vec(payload).map_err(|_| SmsError::Unavailable)?;
    let headers = signed_headers(connection, action, now, &body)?;
    let mut response = client
        .post(ENDPOINT)
        .headers(headers)
        .body(body)
        .send()
        .await
        .map_err(|_| SmsError::Unavailable)?;
    if !response.status().is_success() {
        return Err(SmsError::Unavailable);
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| SmsError::Unavailable)? {
        if chunk.len() > MAX_RESPONSE_BYTES - bytes.len() {
            return Err(SmsError::Unavailable);
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok(bytes)
}

fn signed_headers(
    connection: &SmsConnection<'_>,
    action: &'static str,
    now: OffsetDateTime,
    body: &[u8],
) -> Result<HeaderMap, SmsError> {
    let date = now.to_offset(UtcOffset::UTC).date().to_string();
    let timestamp = now.unix_timestamp();
    let action_lower = action.to_ascii_lowercase();
    let payload_hash = hex::encode(Sha256::digest(body));
    let canonical = format!(
        "POST\n/\n\ncontent-type:{JSON_CONTENT_TYPE}\nhost:{TENCENT_HOST}\nx-tc-action:\
         {action_lower}\n\n{SIGNED_HEADERS}\n{payload_hash}"
    );
    let canonical_hash = hex::encode(Sha256::digest(canonical));
    let scope = format!("{date}/sms/tc3_request");
    let to_sign = format!("{ALGORITHM}\n{timestamp}\n{scope}\n{canonical_hash}");
    let seed = format!("TC3{}", connection.secret_access_key);
    let date_key = sha256_hmac(seed.as_bytes(), &date)?;
    let service_key = sha256_hmac(&date_key, "sms")?;
    let signing_key = sha256_hmac(&service_key, "tc3_request")?;
    let signature = hex::encode(sha256_hmac(&signing_key, &to_sign)?);
    let access_key_id = connection.access_key_id;
    let authorization = format!(
        "{ALGORITHM} Credential={access_key_id}/{scope}, SignedHeaders={SIGNED_HEADERS}, \
         Signature={signature}"
    );
    let mut authorization =
        HeaderValue::from_str(&authorization).map_err(|_| SmsError::Rejected)?;
    authorization.set_sensitive(true);

    let mut headers = HeaderMap::new();
    headers.insert(HOST, HeaderValue::from_static(TENCENT_HOST));
    headers.insert(CONTENT_TYPE, HeaderValue::from_static(JSON_CONTENT_TYPE));
    headers.insert(AUTHORIZATION, authorization);
    headers.insert("x-tc-action", HeaderValue::from_static(action));
    headers.insert("x-tc-version", HeaderValue::from_static(API_VERSION));
    headers.insert("x-tc-timestamp", HeaderValue::from(timestamp));
    headers.insert(
        "x-tc-region",
        HeaderValue::from_str(connection.region).map_err(|_| SmsError::Rejected)?,
    );
    if let Some(token) = connection.session_token {
        let mut token = HeaderValue::from_str(token).map_err(|_| SmsError::Rejected)?;
        token.set_sensitive(true);
        headers.insert("x-tc-token", token);
    }
    Ok(headers)
}

fn sha256_hmac(key: &[u8], value: &str) -> Result<[u8; 32], SmsError> {
    let mut mac = Hmac::<Sha256>::new_from_slice(key).map_err(|_| SmsError::Unavailable)?;
    mac.update(value.as_bytes());
    Ok(mac.finalize().into_bytes().into())
}

fn provider_response(body: &[u8]) -> Result<ProviderResponse, SmsError> {
    let envelope: Envelope = serde_json::from_slice(body).map_err(|_| SmsError::Unavailable)?;
    if let Some(error) = &envelope.response.error {
        return Err(classify_error(&error.code));
    }
    Ok(envelope.response)
}

fn send_result(body: &[u8], target: &str) -> Result<String, SmsError> {
    let statuses = provider_response(body)?
        .send_status_set
        .ok_or(SmsError::Unavailable)?;
    let [status] = statuses.as_slice() else {
        return Err(SmsError::Unavailable);
    };
    if status.phone_number != target {
        return Err(SmsError::Unavailable);
    }
    if status.code != "Ok" {
        return Err(classify_error(&status.code));
    }
    let serial = &status.serial_no;
    if serial.is_empty()
        || serial.len() > 256
        || !serial
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b':' | b'.' | b'_' | b'-'))
    {
        return Err(SmsError::Unavailable);
    }
    Ok(serial.clone())
}

fn receipt_result(
    body: &[u8],
    target: &str,
    message_id: &str,
) -> Result<Option<SmsOutcome>, SmsError> {
    let statuses = provider_response(body)?
        .pull_sms_send_status_set
        .ok_or(SmsError::Unavailable)?;
    if statuses.len() > RECEIPT_LIMIT {
        return Err(SmsError::Unavailable);
    }
    let mut matching = statuses
        .iter()
        .filter(|status| status.phone_number == target && status.serial_no == message_id);
    let Some(status) = matching.next() else {
        return Ok(None);
    };
    if matching.next().is_some() {
        return Err(SmsError::Unavailable);
    }
    match status.report_status.as_str() {
        "SUCCESS" => Ok(Some(SmsOutcome::Succeeded)),
        "FAIL" => Ok(Some(SmsOutcome::Failed)),
        _ => Err(SmsError::Unavailable),
    }
}

fn classify_error(code: &str) -> SmsError {
    // Unknown provider faults may occur after submission and leave the send ambiguous.
    let family = code.split_once('.').map_or(code, |(family, _)| family);
    if matches!(
        family,
        "AuthFailure"
            | "InvalidParameter"
            | "InvalidParameterValue"
            | "LimitExceeded"
            | "MissingParameter"
            | "UnauthorizedOperation"
            | "UnsupportedOperation"
    ) || matches!(
        code,
        "FailedOperation.ContainSensitiveWord"
            | "FailedOperation.FailResolvePacket"
            | "FailedOperation.InsufficientBalanceInSmsPackage"
            | "FailedOperation.JsonParseFail"
            | "FailedOperation.MarketingSendTimeConstraint"
            | "FailedOperation.PhoneNumberInBlacklist"
            | "FailedOperation.PhoneNumberParseFail"
            | "FailedOperation.SignatureIncorrectOrUnapproved"
            | "FailedOperation.TemplateIncorrectOrUnapproved"
            | "FailedOperation.TemplateParamSetNotMatchApprovedTemplate"
            | "FailedOperation.TemplateUnapprovedOrNotExist"
    ) {
        SmsError::Rejected
    } else {
        SmsError::Unavailable
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::expect_used, reason = "test fixture assertions")]

    use serde_json::json;
    use time::{Duration, OffsetDateTime, UtcOffset};

    use super::{
        SmsConnection, SmsError, SmsOutcome, receipt_payload, receipt_result, send_payload,
        send_result, signed_headers,
    };

    const TARGET: &str = "+8618501234444";
    const SERIAL: &str = "5000:1045710669157053657849499619";
    const NOW: i64 = 1_620_734_188;
    const SEND_BODY: &[u8] = br#"{"PhoneNumberSet":["+8618501234444"],"SmsSdkAppId":"1400006666","SignName":"WearBase","TemplateId":"1110","TemplateParamSet":["second","first"],"SessionContext":"record-1"}"#;

    fn connection() -> SmsConnection<'static> {
        SmsConnection {
            region: "ap-guangzhou",
            access_key_id: "fixture-id",
            secret_access_key: "fixture-signing-material",
            session_token: Some("fixture-token"),
            sign_name: "WearBase",
            sdk_app_id: Some("1400006666"),
        }
    }

    fn now() -> OffsetDateTime {
        OffsetDateTime::from_unix_timestamp(NOW).expect("valid fixture date")
    }

    #[test]
    fn test_should_encode_one_recipient_and_positional_template_values() {
        let variables = [
            ("b".to_owned(), "second".to_owned()),
            ("a".to_owned(), "first".to_owned()),
        ];
        let connection = connection();
        let payload = send_payload(&connection, TARGET, "1110", &variables, "record-1")
            .expect("valid test configuration");
        assert_eq!(
            serde_json::to_vec(&payload).expect("serialize request"),
            SEND_BODY
        );
        assert!(matches!(
            send_payload(&connection, TARGET, "1110", &variables, &"x".repeat(512)),
            Err(SmsError::Rejected)
        ));
    }

    #[test]
    fn test_should_sign_the_exact_json_and_utc_date_with_tc3() {
        let headers = signed_headers(&connection(), "SendSms", now(), SEND_BODY)
            .expect("construct signed headers");
        for (name, expected) in [
            ("host", "sms.tencentcloudapi.com"),
            ("content-type", "application/json; charset=utf-8"),
            ("x-tc-action", "SendSms"),
            ("x-tc-version", "2021-01-11"),
            ("x-tc-region", "ap-guangzhou"),
            ("x-tc-timestamp", "1620734188"),
        ] {
            assert_eq!(
                headers.get(name).expect("required header"),
                expected,
                "{name}"
            );
        }
        let token = headers.get("x-tc-token").expect("session token header");
        assert_eq!(token, "fixture-token");
        assert!(token.is_sensitive());
        let authorization = headers.get("authorization").expect("authorization header");
        assert_eq!(
            authorization,
            concat!(
                "TC3-HMAC-SHA256 Credential=fixture-id/2021-05-11/sms/tc3_request, ",
                "SignedHeaders=content-type;host;x-tc-action, ",
                "Signature=8cdbe2eef95566010f019704678df505b3259d3da632e279867cc52dc3207005"
            )
        );
        assert!(authorization.is_sensitive());
        let shifted = now().to_offset(UtcOffset::from_hms(18, 0, 0).expect("valid fixture offset"));
        let shifted_headers = signed_headers(&connection(), "SendSms", shifted, SEND_BODY)
            .expect("construct signed headers");
        assert_eq!(shifted_headers.get("authorization"), Some(authorization));
    }

    #[test]
    fn test_should_keep_an_accepted_message_correlated_to_its_phone() {
        let reply = br#"{"Response":{"SendStatusSet":[{"SerialNo":"5000:1045710669157053657849499619","PhoneNumber":"+8618501234444","Code":"Ok"}]}}"#;
        assert_eq!(
            send_result(reply, TARGET).expect("accepted by provider"),
            SERIAL
        );
        assert!(matches!(
            send_result(reply, "+8618501234445"),
            Err(SmsError::Unavailable)
        ));
        assert!(matches!(
            send_result(
                br#"{"Response":{"SendStatusSet":[{"SerialNo":"","PhoneNumber":"+8618501234444","Code":"Ok"}]}}"#,
                TARGET,
            ),
            Err(SmsError::Unavailable)
        ));
    }

    #[test]
    fn test_should_distinguish_documented_rejection_from_ambiguous_submission() {
        let rejected = br#"{"Response":{"SendStatusSet":[{"SerialNo":"","PhoneNumber":"+8618501234444","Code":"FailedOperation.TemplateParamSetNotMatchApprovedTemplate"}]}}"#;
        let rejected_envelope = br#"{"Response":{"Error":{"Code":"UnauthorizedOperation.SmsSdkAppIdVerifyFail","Message":"ignored"}}}"#;
        let timed_out =
            br#"{"Response":{"Error":{"Code":"InternalError.Timeout","Message":"ignored"}}}"#;
        assert!(matches!(
            send_result(rejected, TARGET),
            Err(SmsError::Rejected)
        ));
        assert!(matches!(
            send_result(rejected_envelope, TARGET),
            Err(SmsError::Rejected)
        ));
        assert!(matches!(
            send_result(timed_out, TARGET),
            Err(SmsError::Unavailable)
        ));
        assert!(matches!(
            send_result(b"malformed", TARGET),
            Err(SmsError::Unavailable)
        ));
    }

    #[test]
    fn test_should_scope_receipt_queries_to_the_phone_and_record_window() {
        let connection = connection();
        let occurred_at = now() - Duration::minutes(3);
        let payload = receipt_payload(&connection, TARGET, occurred_at, now())
            .expect("valid test configuration")
            .expect("queryable send time");
        assert_eq!(
            serde_json::to_value(payload).expect("serialize request"),
            json!({
                "SmsSdkAppId": "1400006666",
                "PhoneNumber": TARGET,
                "BeginTime": NOW - 180,
                "Offset": 0,
                "Limit": 100,
                "EndTime": NOW,
            })
        );
        for out_of_range in [now() - Duration::days(8), now() + Duration::seconds(1)] {
            assert!(
                receipt_payload(&connection, TARGET, out_of_range, now())
                    .expect("valid test configuration")
                    .is_none()
            );
        }
    }

    #[test]
    fn test_should_use_only_the_matching_delivery_report() {
        let reply = br#"{"Response":{"PullSmsSendStatusSet":[
            {"SerialNo":"other","PhoneNumber":"+8618501234444","ReportStatus":"SUCCESS"},
            {"SerialNo":"5000:1045710669157053657849499619","PhoneNumber":"+8618501234445","ReportStatus":"SUCCESS"},
            {"SerialNo":"5000:1045710669157053657849499619","PhoneNumber":"+8618501234444","ReportStatus":"FAIL","Description":"DELIVRD"}
        ]}}"#;
        assert!(matches!(
            receipt_result(reply, TARGET, SERIAL),
            Ok(Some(SmsOutcome::Failed))
        ));
        assert!(matches!(
            receipt_result(reply, "+8618501234445", SERIAL),
            Ok(Some(SmsOutcome::Succeeded))
        ));
        assert!(matches!(receipt_result(reply, TARGET, "missing"), Ok(None)));
        let empty = br#"{"Response":{"PullSmsSendStatusSet":[]}}"#;
        assert!(matches!(receipt_result(empty, TARGET, SERIAL), Ok(None)));
    }

    #[test]
    fn test_should_leave_invalid_delivery_evidence_unavailable() {
        let unknown = br#"{"Response":{"PullSmsSendStatusSet":[
            {"SerialNo":"5000:1045710669157053657849499619","PhoneNumber":"+8618501234444","ReportStatus":"UNKNOWN"}
        ]}}"#;
        let conflicting = br#"{"Response":{"PullSmsSendStatusSet":[
            {"SerialNo":"5000:1045710669157053657849499619","PhoneNumber":"+8618501234444","ReportStatus":"SUCCESS"},
            {"SerialNo":"5000:1045710669157053657849499619","PhoneNumber":"+8618501234444","ReportStatus":"FAIL"}
        ]}}"#;
        for response in [unknown.as_slice(), conflicting.as_slice()] {
            assert!(matches!(
                receipt_result(response, TARGET, SERIAL),
                Err(SmsError::Unavailable)
            ));
        }
    }
}

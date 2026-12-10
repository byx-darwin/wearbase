//! Sends test notifications to AWS simulators and reads their authenticated SQS results.

use std::{
    collections::BTreeMap,
    fmt::{self, Write as _},
};

use hmac::{Hmac, KeyInit, Mac};
use reqwest::{Client, Method, Response, StatusCode};
use serde::{Deserialize, de::DeserializeOwned};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use time::OffsetDateTime;

use super::http_client;

// AWS currently provisions simulator origination numbers only in the US.
// These are the official US success, failure and random simulator destinations.
const SMS_SIMULATORS: [&str; 3] = ["+14254147755", "+14254147167", "+14254147970"];
const EMAIL_SIMULATORS: [&str; 2] = [
    "success@simulator.amazonses.com",
    "bounce@simulator.amazonses.com",
];
const MAX_AWS_RESPONSE: usize = 1024 * 1024;
const RECORD_TAG: &str = "wearbase_record_id";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum SandboxKind {
    Sms,
    Email,
}

pub(crate) struct SandboxConnection<'a> {
    pub(crate) kind: SandboxKind,
    pub(crate) region: &'a str,
    pub(crate) access_key_id: &'a str,
    pub(crate) secret_access_key: &'a str,
    pub(crate) session_token: Option<&'a str>,
    pub(crate) sender: &'a str,
    pub(crate) configuration_set: &'a str,
    pub(crate) queue_url: &'a str,
}

impl fmt::Debug for SandboxConnection<'_> {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("SandboxConnection")
            .field("kind", &self.kind)
            .field("region", &self.region)
            .finish_non_exhaustive()
    }
}

impl SandboxConnection<'_> {
    pub(crate) fn validate(&self) -> Result<(), SandboxError> {
        queue_host(self)?;
        self.validate_credentials()?;
        let valid_sender = match self.kind {
            SandboxKind::Sms => valid_sms_sender(self.sender, self.region),
            SandboxKind::Email => valid_email_sender(self.sender),
        };
        if valid_sender && is_identifier(self.configuration_set, 64) {
            Ok(())
        } else {
            Err(SandboxError::InvalidTarget)
        }
    }

    fn validate_credentials(&self) -> Result<(), SandboxError> {
        if is_identifier(self.access_key_id, 128)
            && valid_credential_value(self.secret_access_key, 512)
            && self
                .session_token
                .is_none_or(|token| valid_credential_value(token, 8192))
        {
            Ok(())
        } else {
            Err(SandboxError::InvalidTarget)
        }
    }
}

pub(crate) struct Rendered<'a> {
    pub(crate) subject: Option<&'a str>,
    pub(crate) text: Option<&'a str>,
    pub(crate) html: Option<&'a str>,
}

impl fmt::Debug for Rendered<'_> {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.debug_struct("Rendered").finish_non_exhaustive()
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum SandboxError {
    InvalidTarget,
    Rejected,
    Unavailable,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum SandboxOutcome {
    Succeeded,
    Failed,
}

pub(crate) struct SandboxEvent {
    pub(crate) record_id: Option<String>,
    pub(crate) message_id: Option<String>,
    pub(crate) outcome: Option<SandboxOutcome>,
    pub(crate) receipt_handle: String,
}

impl fmt::Debug for SandboxEvent {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("SandboxEvent")
            .field("outcome", &self.outcome)
            .finish_non_exhaustive()
    }
}

#[derive(Debug)]
pub(crate) struct SandboxClient {
    client: Client,
}

impl SandboxClient {
    pub(crate) fn new() -> anyhow::Result<Self> {
        let client = http_client::build_client()?;
        Ok(Self { client })
    }

    pub(crate) async fn preflight(
        &self,
        connection: &SandboxConnection<'_>,
        target: &str,
        now: OffsetDateTime,
    ) -> Result<(), SandboxError> {
        let _permit = http_client::try_permit().ok_or(SandboxError::Unavailable)?;
        validate_target(connection, target)?;
        connection.validate()?;
        match connection.kind {
            SandboxKind::Sms => self.check_sms_identity(connection, now).await,
            SandboxKind::Email => self.check_email_feedback(connection, now).await,
        }
    }

    pub(crate) async fn send(
        &self,
        connection: &SandboxConnection<'_>,
        target: &str,
        record_id: &str,
        message: &Rendered<'_>,
        now: OffsetDateTime,
    ) -> Result<String, SandboxError> {
        let _permit = http_client::try_permit().ok_or(SandboxError::Unavailable)?;
        validate_target(connection, target)?;
        connection.validate()?;
        if !valid_record_id(record_id) {
            return Err(SandboxError::InvalidTarget);
        }
        let response = match connection.kind {
            SandboxKind::Sms => {
                self.send_sms(connection, target, record_id, message, now)
                    .await?
            }
            SandboxKind::Email => {
                self.send_email(connection, target, record_id, message, now)
                    .await?
            }
        };
        let message: SubmittedMessage = read_json(response).await?;
        if !is_identifier(&message.message_id, 256) {
            return Err(SandboxError::Unavailable);
        }
        Ok(message.message_id)
    }

    async fn check_sms_identity(
        &self,
        connection: &SandboxConnection<'_>,
        now: OffsetDateTime,
    ) -> Result<(), SandboxError> {
        let sender = connection.sender;
        let describe = self
            .call(
                connection,
                &AwsCall::json(AwsApi::Sms, "PinpointSMSVoiceV2.DescribePhoneNumbers"),
                Some(&json!({"PhoneNumberIds": [sender]})),
                now,
            )
            .await?;
        if !sms_origin_is_simulated(sender, &read_json(describe).await?) {
            return Err(SandboxError::InvalidTarget);
        }
        Ok(())
    }

    async fn send_sms(
        &self,
        connection: &SandboxConnection<'_>,
        target: &str,
        record_id: &str,
        message: &Rendered<'_>,
        now: OffsetDateTime,
    ) -> Result<Response, SandboxError> {
        let text = nonempty_content(message.text).ok_or(SandboxError::InvalidTarget)?;
        self.call(
            connection,
            &AwsCall::json(AwsApi::Sms, "PinpointSMSVoiceV2.SendTextMessage"),
            Some(&json!({
                "OriginationIdentity": connection.sender,
                "DestinationPhoneNumber": target,
                "ConfigurationSetName": connection.configuration_set,
                "MessageBody": text,
                "MessageType": "TRANSACTIONAL",
                "Context": {(RECORD_TAG): record_id},
            })),
            now,
        )
        .await
    }

    async fn send_email(
        &self,
        connection: &SandboxConnection<'_>,
        target: &str,
        record_id: &str,
        message: &Rendered<'_>,
        now: OffsetDateTime,
    ) -> Result<Response, SandboxError> {
        let payload = email_payload(connection, target, record_id, message)?;
        self.call(
            connection,
            &AwsCall::rest(AwsApi::Ses, Method::POST, "/v2/email/outbound-emails"),
            Some(&payload),
            now,
        )
        .await
    }

    async fn check_email_feedback(
        &self,
        connection: &SandboxConnection<'_>,
        now: OffsetDateTime,
    ) -> Result<(), SandboxError> {
        let identity_path = format!("/v2/email/identities/{}", connection.sender);
        let identity: SesIdentity = read_json(
            self.call(
                connection,
                &AwsCall::rest(AwsApi::Ses, Method::GET, &identity_path),
                None,
                now,
            )
            .await?,
        )
        .await?;

        if !identity.verified_for_sending_status || identity.feedback_forwarding_status {
            return Err(SandboxError::InvalidTarget);
        }
        // SES otherwise sends feedback email when it cannot publish bounce/complaint events.
        let set_path = format!(
            "/v2/email/configuration-sets/{}/event-destinations",
            connection.configuration_set
        );
        let response: SesEventDestinations = read_json(
            self.call(
                connection,
                &AwsCall::rest(AwsApi::Ses, Method::GET, &set_path),
                None,
                now,
            )
            .await?,
        )
        .await?;
        if !response
            .event_destinations
            .iter()
            .any(SesEventDestination::publishes_sandbox_outcomes)
        {
            return Err(SandboxError::InvalidTarget);
        }
        Ok(())
    }

    pub(crate) async fn receive(
        &self,
        connection: &SandboxConnection<'_>,
        now: OffsetDateTime,
    ) -> Result<Vec<SandboxEvent>, SandboxError> {
        let _permit = http_client::try_permit().ok_or(SandboxError::Unavailable)?;
        queue_host(connection)?;
        let response = self
            .call(
                connection,
                &AwsCall::json(AwsApi::Sqs, "AmazonSQS.ReceiveMessage"),
                Some(&json!({
                    "QueueUrl": connection.queue_url,
                    "MaxNumberOfMessages": 3,
                    "VisibilityTimeout": 30,
                    "WaitTimeSeconds": 1,
                })),
                now,
            )
            .await?;
        let batch: SqsResponse = read_json(response).await?;
        Ok(batch
            .messages
            .into_iter()
            .filter_map(|message| {
                if message.receipt_handle.is_empty() || message.receipt_handle.len() > 2048 {
                    return None;
                }
                let parsed = event_from_message(connection.kind, &message.body);
                let (record_id, message_id, outcome) = parsed.map_or((None, None, None), |event| {
                    (event.record_id, Some(event.message_id), Some(event.outcome))
                });
                Some(SandboxEvent {
                    record_id,
                    message_id,
                    outcome,
                    receipt_handle: message.receipt_handle,
                })
            })
            .collect())
    }

    pub(crate) async fn acknowledge(
        &self,
        connection: &SandboxConnection<'_>,
        receipt_handle: &str,
        now: OffsetDateTime,
    ) -> Result<(), SandboxError> {
        let _permit = http_client::try_permit().ok_or(SandboxError::Unavailable)?;
        queue_host(connection)?;
        if receipt_handle.is_empty() || receipt_handle.len() > 2048 {
            return Err(SandboxError::InvalidTarget);
        }
        self.call(
            connection,
            &AwsCall::json(AwsApi::Sqs, "AmazonSQS.DeleteMessage"),
            Some(&json!({
                "QueueUrl": connection.queue_url,
                "ReceiptHandle": receipt_handle,
            })),
            now,
        )
        .await?;
        Ok(())
    }

    async fn call(
        &self,
        connection: &SandboxConnection<'_>,
        call: &AwsCall<'_>,
        payload: Option<&Value>,
        now: OffsetDateTime,
    ) -> Result<Response, SandboxError> {
        let host = service_host(call.api, connection.region)?;
        let body = payload
            .map_or_else(|| Ok(Vec::new()), serde_json::to_vec)
            .map_err(|_| SandboxError::Unavailable)?;
        let (authorization, headers) = authorization(connection, call, &host, &body, now)?;
        let mut request = self
            .client
            .request(call.method.clone(), format!("https://{host}{}", call.path));
        for (name, value) in headers
            .into_iter()
            .chain([("authorization", authorization)])
        {
            let mut value = reqwest::header::HeaderValue::from_str(&value)
                .map_err(|_| SandboxError::InvalidTarget)?;
            value.set_sensitive(matches!(name, "authorization" | "x-amz-security-token"));
            request = request.header(name, value);
        }
        let response = request
            .body(body)
            .send()
            .await
            .map_err(|_| SandboxError::Unavailable)?;
        if response.status().is_success() {
            Ok(response)
        } else if response.status().is_client_error()
            && response.status() != StatusCode::TOO_MANY_REQUESTS
        {
            Err(SandboxError::Rejected)
        } else {
            Err(SandboxError::Unavailable)
        }
    }
}

pub(crate) fn validate_target(
    connection: &SandboxConnection<'_>,
    target: &str,
) -> Result<(), SandboxError> {
    if match connection.kind {
        SandboxKind::Sms => SMS_SIMULATORS.contains(&target),
        SandboxKind::Email => EMAIL_SIMULATORS.contains(&target),
    } {
        Ok(())
    } else {
        Err(SandboxError::InvalidTarget)
    }
}

fn queue_host(connection: &SandboxConnection<'_>) -> Result<String, SandboxError> {
    let host = service_host(AwsApi::Sqs, connection.region)?;
    let path = connection
        .queue_url
        .strip_prefix(&format!("https://{host}/"))
        .ok_or(SandboxError::InvalidTarget)?;
    let (account, queue) = path.split_once('/').ok_or(SandboxError::InvalidTarget)?;
    if account.len() == 12
        && account.bytes().all(|byte| byte.is_ascii_digit())
        && is_identifier(queue, 80)
    {
        Ok(host)
    } else {
        Err(SandboxError::InvalidTarget)
    }
}

fn is_identifier(value: &str, max_bytes: usize) -> bool {
    !value.is_empty()
        && value.len() <= max_bytes
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
}

fn valid_sms_sender(value: &str, region: &str) -> bool {
    if value.starts_with("phone-") {
        return is_identifier(value, 128);
    }
    let Some(account_and_id) = value.strip_prefix(&format!("arn:aws:sms-voice:{region}:")) else {
        return false;
    };
    account_and_id
        .split_once(":phone-number/")
        .is_some_and(|(account, id)| {
            account.len() == 12
                && account.bytes().all(|byte| byte.is_ascii_digit())
                && id.starts_with("phone-")
                && is_identifier(id, 128)
        })
}

fn valid_email_sender(value: &str) -> bool {
    value.len() <= 254
        && value.split_once('@').is_some_and(|(local, domain)| {
            !local.is_empty()
                && local.len() <= 64
                && local.bytes().all(|byte| {
                    byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'+' | b'_' | b'-')
                })
                && domain.contains('.')
                && domain.split('.').all(|part| {
                    !part.is_empty()
                        && part
                            .bytes()
                            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
                })
        })
}

fn nonempty_content(value: Option<&str>) -> Option<&str> {
    value.filter(|content| !content.is_empty())
}

fn email_payload(
    connection: &SandboxConnection<'_>,
    target: &str,
    record_id: &str,
    message: &Rendered<'_>,
) -> Result<Value, SandboxError> {
    let subject = nonempty_content(message.subject).ok_or(SandboxError::InvalidTarget)?;
    let mut body = Map::new();
    for (kind, content) in [("Text", message.text), ("Html", message.html)] {
        if let Some(content) = nonempty_content(content) {
            body.insert(
                kind.to_owned(),
                json!({"Charset": "UTF-8", "Data": content}),
            );
        }
    }
    if body.is_empty() {
        return Err(SandboxError::InvalidTarget);
    }
    Ok(json!({
        "FromEmailAddress": connection.sender,
        "Destination": {"ToAddresses": [target]},
        "ConfigurationSetName": connection.configuration_set,
        "EmailTags": [{"Name": RECORD_TAG, "Value": record_id}],
        "ConfigurationOverrides": {"Tracking": {"ClickTrackingEnabled": "DISABLED", "OpenTrackingEnabled": "DISABLED"}},
        "Content": {"Simple": {"Subject": {"Charset": "UTF-8", "Data": subject}, "Body": body}},
    }))
}

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct SubmittedMessage {
    message_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct DescribeNumbers {
    #[serde(default)]
    phone_numbers: Vec<PhoneNumber>,
}

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct PhoneNumber {
    #[serde(rename = "PhoneNumberId")]
    id: String,
    #[serde(rename = "PhoneNumberArn")]
    arn: String,
    number_type: String,
    iso_country_code: String,
    status: String,
}

fn sms_origin_is_simulated(sender: &str, described: &DescribeNumbers) -> bool {
    described
        .phone_numbers
        .as_slice()
        .first()
        .is_some_and(|number| {
            described.phone_numbers.len() == 1
                && (sender == number.id || sender == number.arn)
                && number.number_type == "SIMULATOR"
                && number.iso_country_code == "US"
                && number.status == "ACTIVE"
        })
}

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct SesIdentity {
    verified_for_sending_status: bool,
    feedback_forwarding_status: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct SesEventDestinations {
    event_destinations: Vec<SesEventDestination>,
}

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct SesEventDestination {
    enabled: bool,
    matching_event_types: Vec<String>,
    sns_destination: Option<SesSnsDestination>,
}

impl SesEventDestination {
    fn publishes_sandbox_outcomes(&self) -> bool {
        self.enabled
            && self
                .sns_destination
                .as_ref()
                .is_some_and(|sns| sns.topic_arn.starts_with("arn:aws:sns:"))
            && ["DELIVERY", "BOUNCE", "COMPLAINT"].iter().all(|required| {
                self.matching_event_types
                    .iter()
                    .any(|event| event == required)
            })
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct SesSnsDestination {
    topic_arn: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct SqsResponse {
    #[serde(default)]
    messages: Vec<SqsMessage>,
}

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct SqsMessage {
    receipt_handle: String,
    body: String,
}

#[derive(Deserialize)]
#[serde(tag = "Type")]
enum SnsEnvelope<'a> {
    Notification {
        #[serde(rename = "Message", borrow)]
        message: std::borrow::Cow<'a, str>,
    },
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SmsEvent<'a> {
    message_id: &'a str,
    event_type: &'a str,
    is_final: bool,
    destination_phone_number: &'a str,
    #[serde(borrow)]
    context: Option<SmsContext<'a>>,
}

#[derive(Deserialize)]
struct SmsContext<'a> {
    wearbase_record_id: Option<&'a str>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SesEvent<'a> {
    #[serde(alias = "notificationType")]
    event_type: &'a str,
    #[serde(borrow)]
    mail: SesMail<'a>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SesMail<'a> {
    message_id: &'a str,
    destination: Vec<&'a str>,
    #[serde(borrow)]
    tags: Option<SesTags<'a>>,
}

#[derive(Deserialize)]
struct SesTags<'a> {
    #[serde(borrow)]
    wearbase_record_id: Option<Vec<&'a str>>,
}

struct ParsedEvent {
    record_id: Option<String>,
    message_id: String,
    outcome: SandboxOutcome,
}

fn event_from_message(kind: SandboxKind, body: &str) -> Option<ParsedEvent> {
    let sns = serde_json::from_str::<SnsEnvelope<'_>>(body).ok();
    let payload = match sns.as_ref() {
        Some(SnsEnvelope::Notification { message }) => message.as_ref(),
        None => body,
    };
    let (record_id, message_id, outcome) = match kind {
        SandboxKind::Sms => {
            let event: SmsEvent<'_> = serde_json::from_str(payload).ok()?;
            if !event.is_final || !SMS_SIMULATORS.contains(&event.destination_phone_number) {
                return None;
            }
            let outcome = match event.event_type {
                "TEXT_SUCCESSFUL" | "TEXT_DELIVERED" => SandboxOutcome::Succeeded,
                "TEXT_BLOCKED"
                | "TEXT_TTL_EXPIRED"
                | "TEXT_CARRIER_UNREACHABLE"
                | "TEXT_INVALID"
                | "TEXT_INVALID_MESSAGE"
                | "TEXT_CARRIER_BLOCKED"
                | "TEXT_UNREACHABLE"
                | "TEXT_SPAM"
                | "TEXT_UNKNOWN"
                | "TEXT_PROTECT_BLOCKED" => SandboxOutcome::Failed,
                _ => return None,
            };
            (
                event.context.and_then(|context| context.wearbase_record_id),
                event.message_id,
                outcome,
            )
        }
        SandboxKind::Email => {
            let event: SesEvent<'_> = serde_json::from_str(payload).ok()?;
            if !matches!(event.mail.destination.as_slice(), [target] if EMAIL_SIMULATORS.contains(target))
            {
                return None;
            }
            let outcome = match event.event_type {
                "Delivery" => SandboxOutcome::Succeeded,
                "Bounce" | "Reject" | "Rendering Failure" => SandboxOutcome::Failed,
                _ => return None,
            };
            let record_id = event
                .mail
                .tags
                .and_then(|tags| tags.wearbase_record_id)
                .and_then(|values| match values.as_slice() {
                    [id] => Some(*id),
                    _ => None,
                });
            (record_id, event.mail.message_id, outcome)
        }
    };
    is_identifier(message_id, 256).then(|| ParsedEvent {
        record_id: record_id
            .filter(|id| valid_record_id(id))
            .map(str::to_owned),
        message_id: message_id.to_owned(),
        outcome,
    })
}

pub(super) fn valid_record_id(value: &str) -> bool {
    value.len() == 32
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || matches!(byte, b'a'..=b'f'))
}

async fn read_json<T: DeserializeOwned>(mut response: Response) -> Result<T, SandboxError> {
    let mut body = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|_| SandboxError::Unavailable)?
    {
        if chunk.len() > MAX_AWS_RESPONSE - body.len() {
            return Err(SandboxError::Unavailable);
        }
        body.extend_from_slice(&chunk);
    }
    serde_json::from_slice(&body).map_err(|_| SandboxError::Unavailable)
}

#[derive(Clone, Copy)]
enum AwsApi {
    Sms,
    Ses,
    Sqs,
}

impl AwsApi {
    fn host_prefix(self) -> &'static str {
        match self {
            Self::Sms => "sms-voice",
            Self::Ses => "email",
            Self::Sqs => "sqs",
        }
    }

    fn signing_name(self) -> &'static str {
        match self {
            Self::Ses => "ses",
            other => other.host_prefix(),
        }
    }
}

fn service_host(api: AwsApi, region: &str) -> Result<String, SandboxError> {
    if region.is_empty()
        || region.len() > 32
        || !region.split('-').all(|part| {
            !part.is_empty()
                && part
                    .bytes()
                    .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit())
        })
    {
        return Err(SandboxError::InvalidTarget);
    }
    Ok(format!("{}.{region}.amazonaws.com", api.host_prefix()))
}

struct AwsCall<'a> {
    api: AwsApi,
    method: Method,
    path: &'a str,
    target: Option<&'static str>,
}

impl<'a> AwsCall<'a> {
    fn json(api: AwsApi, target: &'static str) -> Self {
        Self {
            api,
            method: Method::POST,
            path: "/",
            target: Some(target),
        }
    }

    fn rest(api: AwsApi, method: Method, path: &'a str) -> Self {
        Self {
            api,
            method,
            path,
            target: None,
        }
    }
}

type SignedHeaders = BTreeMap<&'static str, String>;

fn authorization(
    connection: &SandboxConnection<'_>,
    call: &AwsCall<'_>,
    host: &str,
    body: &[u8],
    now: OffsetDateTime,
) -> Result<(String, SignedHeaders), SandboxError> {
    connection.validate_credentials()?;
    let now = now.to_offset(time::UtcOffset::UTC);
    let day = format!(
        "{:04}{:02}{:02}",
        now.year(),
        u8::from(now.month()),
        now.day()
    );
    let timestamp = format!(
        "{day}T{:02}{:02}{:02}Z",
        now.hour(),
        now.minute(),
        now.second()
    );
    let mut headers =
        BTreeMap::from([("host", host.to_owned()), ("x-amz-date", timestamp.clone())]);
    if let Some(target) = call.target {
        headers.insert("content-type", "application/x-amz-json-1.0".to_owned());
        headers.insert("x-amz-target", target.to_owned());
    } else if !body.is_empty() {
        headers.insert("content-type", "application/json".to_owned());
    }
    if let Some(token) = connection.session_token {
        headers.insert("x-amz-security-token", token.to_owned());
    }
    let signed_names = headers.keys().copied().collect::<Vec<_>>().join(";");
    let mut signed_values = String::new();
    for (key, value) in &headers {
        let _ = writeln!(signed_values, "{key}:{value}");
    }
    let canonical_request = format!(
        "{}\n{}\n\n{signed_values}\n{signed_names}\n{}",
        call.method,
        canonical_path(call.path),
        digest(body)
    );
    let service = call.api.signing_name();
    let scope = format!(
        "{day}/{region}/{service}/aws4_request",
        region = connection.region
    );
    let to_sign = format!(
        "AWS4-HMAC-SHA256\n{timestamp}\n{scope}\n{}",
        digest(canonical_request.as_bytes())
    );
    let root_key = format!("AWS4{}", connection.secret_access_key);
    let date_key = mac(root_key.as_bytes(), day.as_bytes())?;
    let region_key = mac(&date_key, connection.region.as_bytes())?;
    let service_key = mac(&region_key, service.as_bytes())?;
    let signing_key = mac(&service_key, b"aws4_request")?;
    let signature = hex::encode(mac(&signing_key, to_sign.as_bytes())?);
    let authorization = format!(
        "AWS4-HMAC-SHA256 Credential={}/{scope}, SignedHeaders={signed_names}, \
         Signature={signature}",
        connection.access_key_id,
    );
    Ok((authorization, headers))
}

fn canonical_path(path: &str) -> String {
    let mut encoded = String::with_capacity(path.len());
    for byte in path.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'/' | b'-' | b'_' | b'.' | b'~') {
            encoded.push(char::from(byte));
        } else {
            let _ = write!(encoded, "%{byte:02X}");
        }
    }
    encoded
}

fn valid_credential_value(value: &str, max_bytes: usize) -> bool {
    !value.is_empty()
        && value.len() <= max_bytes
        && value.bytes().all(|byte| byte.is_ascii_graphic())
}

fn digest(value: &[u8]) -> String {
    hex::encode(Sha256::digest(value))
}

fn mac(key: &[u8], value: &[u8]) -> Result<[u8; 32], SandboxError> {
    let mut signer = Hmac::<Sha256>::new_from_slice(key).map_err(|_| SandboxError::Unavailable)?;
    signer.update(value);
    Ok(signer.finalize().into_bytes().into())
}

#[cfg(test)]
mod tests;

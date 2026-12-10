#![allow(clippy::expect_used, reason = "test fixture assertions")]

use reqwest::Method;
use time::OffsetDateTime;

use super::{
    AwsApi, AwsCall, EMAIL_SIMULATORS, ParsedEvent, Rendered, SMS_SIMULATORS, SandboxConnection,
    SandboxKind, SandboxOutcome, authorization, email_payload, event_from_message, queue_host,
    sms_origin_is_simulated, validate_target,
};

const RECORD_ID: &str = "0168139de1640c2f6ea4436939b77494";

#[test]
fn test_should_disable_ses_tracking_with_aws_feature_status_values() {
    let payload = email_payload(
        &connection(SandboxKind::Email),
        "success@simulator.amazonses.com",
        RECORD_ID,
        &Rendered {
            subject: Some("Sandbox"),
            text: Some("Fixture"),
            html: None,
        },
    )
    .expect("valid fixture payload");
    for (pointer, value) in [
        (
            "/ConfigurationOverrides/Tracking/ClickTrackingEnabled",
            "DISABLED",
        ),
        (
            "/ConfigurationOverrides/Tracking/OpenTrackingEnabled",
            "DISABLED",
        ),
        ("/EmailTags/0/Name", "wearbase_record_id"),
        ("/EmailTags/0/Value", RECORD_ID),
    ] {
        assert_eq!(
            payload.pointer(pointer).and_then(serde_json::Value::as_str),
            Some(value)
        );
    }
}

fn connection(kind: SandboxKind) -> SandboxConnection<'static> {
    SandboxConnection {
        kind,
        region: "us-east-1",
        access_key_id: "test-key-id",
        secret_access_key: "test-secret",
        session_token: Some("test-token"),
        sender: "test@example.invalid",
        configuration_set: "wearbase-sandbox",
        queue_url: "https://sqs.us-east-1.amazonaws.com/123456789012/test-queue",
    }
}

#[test]
fn test_should_allow_only_provider_documented_simulator_targets() {
    let sms = connection(SandboxKind::Sms);
    for simulator in ["+14254147755", "+14254147167", "+14254147970"] {
        assert!(validate_target(&sms, simulator).is_ok());
    }
    assert!(validate_target(&sms, "+12065550100").is_err());
    assert!(validate_target(&sms, "+447860019066").is_err());

    let email = connection(SandboxKind::Email);
    assert!(validate_target(&email, "success@simulator.amazonses.com").is_ok());
    assert!(validate_target(&email, "bounce@simulator.amazonses.com").is_ok());
    assert!(validate_target(&email, "recipient@example.invalid").is_err());
    assert!(
        validate_target(
            &email,
            "success@simulator.amazonses.com,recipient@example.invalid"
        )
        .is_err()
    );
}

#[test]
fn test_should_validate_the_regional_queue_and_simulator_sender() {
    let mut sms = connection(SandboxKind::Sms);
    sms.sender = "phone-a";
    assert!(sms.validate().is_ok());
    let describe = |number_type: &str| super::DescribeNumbers {
        phone_numbers: vec![super::PhoneNumber {
            id: "phone-a".to_owned(),
            arn: "arn:aws:sms-voice:us-east-1:123456789012:phone-number/phone-a".to_owned(),
            number_type: number_type.to_owned(),
            iso_country_code: "US".to_owned(),
            status: "ACTIVE".to_owned(),
        }],
    };
    assert!(sms_origin_is_simulated(sms.sender, &describe("SIMULATOR")));
    assert!(!sms_origin_is_simulated(sms.sender, &describe("LONG_CODE")));
    assert!(!sms_origin_is_simulated("phone-b", &describe("SIMULATOR")));
    assert!(queue_host(&sms).is_ok());
    for url in [
        "https://sqs.us-east-2.amazonaws.com/123456789012/test-queue",
        "https://sqs.us-east-1.amazonaws.com.invalid/123456789012/test-queue",
        "https://sqs.us-east-1.amazonaws.com/123456789012/test-queue?redirect=1",
        "https://sqs.us-east-1.amazonaws.com/123456789012/test-queue/../other",
    ] {
        sms.queue_url = url;
        assert!(queue_host(&sms).is_err(), "{url}");
    }
    let mut email = connection(SandboxKind::Email);
    assert!(email.validate().is_ok());
    email.sender = "test@example.invalid?query=value";
    assert!(email.validate().is_err());
}

#[test]
fn test_should_sign_aws_sqs_post_with_a_session_token() {
    let connection = connection(SandboxKind::Sms);
    let aws_call = AwsCall::json(AwsApi::Sqs, "AmazonSQS.ReceiveMessage");
    let timestamp = OffsetDateTime::from_unix_timestamp(1_796_991_194).expect("test clock");
    assert_eq!(aws_call.method, Method::POST);
    let (auth, _) = authorization(
        &connection,
        &aws_call,
        "sqs.us-east-1.amazonaws.com",
        b"{}",
        timestamp,
    )
    .expect("fixture signing");
    assert_eq!(
        auth,
        "AWS4-HMAC-SHA256 Credential=test-key-id/20261211/us-east-1/sqs/aws4_request, \
         SignedHeaders=content-type;host;x-amz-date;x-amz-security-token;x-amz-target, \
         Signature=674e00d9fe4f3e50ecf644ffb6307f86ccb6734ee6816cc2ed59d17c92d3ef8c"
    );
}

#[test]
fn test_should_record_terminal_delivery_and_skip_intermediate_events() {
    let sms_success = r#"{"eventType":"TEXT_SUCCESSFUL","isFinal":true,"messageId":"sms-1","destinationPhoneNumber":"+14254147755"}"#;
    let sms_failure = r#"{"eventType":"TEXT_UNREACHABLE","isFinal":true,"messageId":"sms-2","destinationPhoneNumber":"+14254147167"}"#;
    let sms_queued = r#"{"eventType":"TEXT_QUEUED","isFinal":false,"messageId":"sms-3","destinationPhoneNumber":"+14254147755"}"#;
    let email_delivery = serde_json::json!({"Type": "Notification", "Message": r#"{"eventType":"Delivery","mail":{"messageId":"ses-1","destination":["success@simulator.amazonses.com"]}}"#});
    let email_bounce = r#"{"eventType":"Bounce","mail":{"messageId":"ses-2","destination":["bounce@simulator.amazonses.com"]}}"#;
    for (kind, payload, id, outcome) in [
        (
            SandboxKind::Sms,
            sms_success,
            "sms-1",
            SandboxOutcome::Succeeded,
        ),
        (
            SandboxKind::Sms,
            sms_failure,
            "sms-2",
            SandboxOutcome::Failed,
        ),
        (
            SandboxKind::Email,
            &email_delivery.to_string(),
            "ses-1",
            SandboxOutcome::Succeeded,
        ),
        (
            SandboxKind::Email,
            email_bounce,
            "ses-2",
            SandboxOutcome::Failed,
        ),
    ] {
        let ParsedEvent {
            message_id,
            record_id,
            outcome: actual,
        } = event_from_message(kind, payload).expect("final event");
        assert_eq!(message_id, id);
        assert_eq!(record_id, None);
        assert_eq!(actual, outcome);
    }
    assert!(event_from_message(SandboxKind::Sms, sms_queued).is_none());
    assert!(event_from_message(SandboxKind::Email, sms_success).is_none());
}

#[test]
fn test_should_accept_only_unambiguous_wearbase_receipt_correlation() {
    let sms = |record| {
        serde_json::json!({
            "eventType": "TEXT_SUCCESSFUL", "isFinal": true, "messageId": "sms-1",
            "destinationPhoneNumber": SMS_SIMULATORS[0], "context": {"wearbase_record_id": record}
        })
    };
    let email = |tags| {
        serde_json::json!({
            "eventType": "Delivery", "mail": {"messageId": "ses-1",
            "destination": [EMAIL_SIMULATORS[0]], "tags": {"wearbase_record_id": tags}}
        })
    };
    for (kind, event) in [
        (SandboxKind::Sms, sms(RECORD_ID)),
        (SandboxKind::Email, email(vec![RECORD_ID])),
    ] {
        assert_eq!(
            event_from_message(kind, &event.to_string())
                .expect("terminal event")
                .record_id
                .as_deref(),
            Some(RECORD_ID)
        );
    }
    for (kind, event) in [
        (SandboxKind::Sms, sms("0168139DE1640C2F6EA4436939B77494")),
        (SandboxKind::Email, email(vec![RECORD_ID, RECORD_ID])),
        (SandboxKind::Email, email(vec!["short"])),
    ] {
        assert_eq!(
            event_from_message(kind, &event.to_string())
                .expect("terminal event")
                .record_id,
            None
        );
    }
}

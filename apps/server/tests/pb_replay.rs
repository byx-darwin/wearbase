//! PB (protobuf) wire-level replay for `WearBase` v0.1.
//!
//! Drives the full approval → login → TOTP → session → IAM journey through
//! [`wearbase_server::pb_transport::dispatch`], which decodes serialized
//! `wearbase.admin.v1` messages, runs the same guard + service pipeline as the
//! HTTP transport, and returns either a serialized response or a
//! `google.rpc.Status` carrying the typed `BusinessError`. This proves the PB
//! path replays the contract's success, failure, and metadata fixtures against
//! the real service layer.

#![allow(
    clippy::expect_used,
    clippy::panic,
    clippy::unwrap_used,
    reason = "test setup and assertions surface failures directly"
)]

use std::sync::Arc;

use prost::Message;
use time::OffsetDateTime;
use wearbase_server::{
    domain::{EnterpriseProvider, MockEnterpriseProvider, Permission, TotpVerifier},
    pb_transport::{PbMetadata, PbOutcome, dispatch},
    proto::admin::v1::{self, BusinessError},
    service::{AppConfig, AppState, Clock, FixedClock},
};

const ORIGIN: &str = "https://admin.example.test";

fn now() -> OffsetDateTime {
    OffsetDateTime::from_unix_timestamp(1_893_456_000).expect("valid timestamp")
}

fn state_with_rate_limit(rate_limit: u64) -> (AppState, Arc<FixedClock>) {
    let clock: Arc<FixedClock> = Arc::new(FixedClock::new(now()));
    let state = AppState::new(
        AppConfig {
            enterprise: Some(EnterpriseProvider::Feishu),
            test_identities: true,
            rate_limit,
            public_origin: Some(ORIGIN.to_owned()),
            ..AppConfig::default()
        },
        Arc::new(MockEnterpriseProvider),
        Arc::clone(&clock) as Arc<dyn Clock>,
    );
    (state, clock)
}

fn meta() -> PbMetadata {
    PbMetadata {
        origin: Some(ORIGIN.to_owned()),
        ..PbMetadata::default()
    }
}

fn encode<M: Message>(message: &M) -> Vec<u8> {
    message.encode_to_vec()
}

/// Decodes a successful response, panicking on a PB error.
fn decode_ok<M: Message + Default>(outcome: &PbOutcome) -> M {
    match outcome {
        PbOutcome::Ok(ok) => M::decode(ok.message.as_slice()).expect("decode response"),
        PbOutcome::Err(err) => panic!("expected success, got status {}", err.status.code),
    }
}

/// Returns the `google.rpc.Code` of a PB error.
fn error_code(outcome: &PbOutcome) -> i32 {
    match outcome {
        PbOutcome::Err(err) => err.status.code,
        PbOutcome::Ok(_) => panic!("expected an error"),
    }
}

/// Decodes the typed `BusinessError` detail from a PB error.
fn business_error(outcome: &PbOutcome) -> BusinessError {
    match outcome {
        PbOutcome::Err(err) => {
            let detail = err.status.details.first().expect("typed detail");
            assert_eq!(
                detail.type_url,
                "type.googleapis.com/wearbase.admin.v1.BusinessError"
            );
            BusinessError::decode(detail.value.as_slice()).expect("decode business error")
        }
        PbOutcome::Ok(_) => panic!("expected an error"),
    }
}

/// Seeds a session for `user_id` and returns its credential and CSRF token.
async fn seed_session(state: &AppState, user_id: &str) -> (String, String) {
    let expiry = now() + state.config.session_ttl;
    let (credential, _public_id, csrf) = state
        .store
        .create_session(user_id, Permission::all().to_vec(), expiry)
        .await
        .expect("seed session");
    (credential, csrf)
}

#[tokio::test]
async fn test_should_require_dictionary_grant_and_describe_both_rpc_transports() {
    let (state, _clock) = state_with_rate_limit(1000);
    let rpc = "IamService/ListApiResources";
    let body = encode(&v1::ListApiResourcesRequest {});
    let (reviewer, _) = seed_session(&state, "admin_reviewer").await;
    let (admin, _) = seed_session(&state, "admin").await;
    let denied = dispatch(
        &state,
        rpc,
        &body,
        &PbMetadata {
            session_token: Some(reviewer),
            ..meta()
        },
        now(),
        "req-api-denied",
    )
    .await;
    assert_eq!(error_code(&denied), 7);
    let allowed = dispatch(
        &state,
        rpc,
        &body,
        &PbMetadata {
            session_token: Some(admin),
            ..meta()
        },
        now(),
        "req-api-allowed",
    )
    .await;
    let items = decode_ok::<v1::ListApiResourcesResponse>(&allowed).items;
    let session = items
        .iter()
        .find(|item| item.rpc == "AuthService/GetSession")
        .expect("registered session route");
    assert_eq!(session.json_method, "GET");
    assert_eq!(session.json_path, "/api/admin/v1/session");
    assert_eq!(session.protobuf_path, "/pb/admin/v1/AuthService/GetSession");
    assert!(items.iter().any(|item| item.rpc == rpc));
}

#[tokio::test]
#[allow(
    clippy::too_many_lines,
    reason = "the replay walks the full approval → login → session → error journey in one flow"
)]
async fn test_should_replay_pb_login_session_logout_and_errors() {
    let (state, _clock) = state_with_rate_limit(1000);

    // ── Apply → Review(approve) ─────────────────────────────────────────
    let start = dispatch(
        &state,
        "AuthService/StartLogin",
        &encode(&v1::StartLoginRequest { purpose: 1 }), // APPLY
        &meta(),
        now(),
        "req-1",
    )
    .await;
    let start_view = decode_ok::<v1::StartLoginResponse>(&start);
    let login_state = start_view.state.clone();
    let browser_nonce = match &start {
        PbOutcome::Ok(ok) => ok.browser_nonce.clone().expect("nonce metadata"),
        PbOutcome::Err(_) => panic!("expected StartLogin success"),
    };

    let mut complete_meta = meta();
    complete_meta.browser_nonce = Some(browser_nonce);
    let complete = dispatch(
        &state,
        "AuthService/CompleteEnterpriseLogin",
        &encode(&v1::CompleteEnterpriseLoginRequest {
            state: login_state,
            code: "fixture-code".to_owned(),
        }),
        &complete_meta,
        now(),
        "req-2",
    )
    .await;
    let proof = decode_ok::<v1::CompleteEnterpriseLoginResponse>(&complete)
        .application_proof
        .expect("proof");

    let applied = dispatch(
        &state,
        "AccessService/Apply",
        &encode(&v1::ApplyRequest {
            application_proof: proof,
            department_id: None,
            display_name: "测试 A".to_owned(),
        }),
        &meta(),
        now(),
        "req-3",
    )
    .await;
    let application_id = decode_ok::<v1::ApplyResponse>(&applied).application_id;

    // Reviewer approves with the viewer role.
    let (reviewer_credential, reviewer_csrf) = seed_session(&state, "admin_reviewer").await;
    let reviewer_meta = PbMetadata {
        session_token: Some(reviewer_credential),
        csrf_token: Some(reviewer_csrf),
        ..meta()
    };
    let review = dispatch(
        &state,
        "AccessService/Review",
        &encode(&v1::ReviewRequest {
            application_id,
            decision: v1::ReviewDecision::Approve as i32,
            role_id: Some("viewer".to_owned()),
            expected_revision: 1,
            ..Default::default()
        }),
        &reviewer_meta,
        now(),
        "req-4",
    )
    .await;
    let review_view = decode_ok::<v1::ReviewResponse>(&review);
    assert!(review_view.role_assigned);

    // ── Login → first TOTP binding → VerifyTotp (success) ────────────────
    let login_start = dispatch(
        &state,
        "AuthService/StartLogin",
        &encode(&v1::StartLoginRequest { purpose: 2 }), // LOGIN
        &meta(),
        now(),
        "req-5",
    )
    .await;
    let login_start_view = decode_ok::<v1::StartLoginResponse>(&login_start);
    let nonce = match &login_start {
        PbOutcome::Ok(ok) => ok.browser_nonce.clone().expect("nonce"),
        PbOutcome::Err(_) => panic!("expected StartLogin success"),
    };
    let mut login_complete_meta = meta();
    login_complete_meta.browser_nonce = Some(nonce);
    let login_complete = dispatch(
        &state,
        "AuthService/CompleteEnterpriseLogin",
        &encode(&v1::CompleteEnterpriseLoginRequest {
            state: login_start_view.state,
            code: "fixture-code".to_owned(),
        }),
        &login_complete_meta,
        now(),
        "req-6",
    )
    .await;
    let login_view = decode_ok::<v1::CompleteEnterpriseLoginResponse>(&login_complete);
    assert_eq!(login_view.totp_binding_required, Some(true));
    let challenge = login_view.challenge.expect("challenge");

    let binding = dispatch(
        &state,
        "AuthService/BeginTotpBinding",
        &encode(&v1::BeginTotpBindingRequest {
            challenge: challenge.clone(),
        }),
        &meta(),
        now(),
        "req-7",
    )
    .await;
    let secret = decode_ok::<v1::BeginTotpBindingResponse>(&binding).secret;
    let code = TotpVerifier::current_code(&secret, now()).expect("code");

    let verify = dispatch(
        &state,
        "AuthService/VerifyTotp",
        &encode(&v1::VerifyTotpRequest { challenge, code }),
        &meta(),
        now(),
        "req-8",
    )
    .await;
    let session_view = decode_ok::<v1::VerifyTotpResponse>(&verify);
    assert_eq!(session_view.user_id, "uA");
    assert_eq!(session_view.permissions, vec!["user:read"]);
    let (session_token, csrf_token) = match &verify {
        PbOutcome::Ok(ok) => (
            ok.session_token.clone().expect("session metadata"),
            ok.csrf_token.clone().expect("csrf metadata"),
        ),
        PbOutcome::Err(_) => panic!("expected VerifyTotp success"),
    };

    // ── GetSession returns the same four-field view ──────────────────────
    let session_meta = PbMetadata {
        session_token: Some(session_token.clone()),
        ..meta()
    };
    let get_session = dispatch(
        &state,
        "AuthService/GetSession",
        &[],
        &session_meta,
        now(),
        "req-9",
    )
    .await;
    let view = decode_ok::<v1::GetSessionResponse>(&get_session);
    assert_eq!(view.session_id, session_view.session_id);
    assert_eq!(view.user_id, session_view.user_id);
    assert_eq!(view.permissions, session_view.permissions);
    assert_eq!(view.expires_at, session_view.expires_at);

    // ── 403: viewer writes role permissions ──────────────────────────────
    let viewer_meta = PbMetadata {
        session_token: Some(session_token.clone()),
        csrf_token: Some(csrf_token.clone()),
        ..meta()
    };
    let forbidden = dispatch(
        &state,
        "IamService/SetRolePermissions",
        &encode(&v1::SetRolePermissionsRequest {
            role_id: "viewer".to_owned(),
            permissions: vec![],
            expected_revision: 1,
            ..Default::default()
        }),
        &viewer_meta,
        now(),
        "req-10",
    )
    .await;
    assert_eq!(error_code(&forbidden), 7); // PERMISSION_DENIED
    let business = business_error(&forbidden);
    assert_eq!(business.code, 40302);
    assert_eq!(business.msg, "permission_denied");

    // ── 409: admin writes without a confirmation ─────────────────────────
    let (admin_credential, admin_csrf) = seed_session(&state, "admin").await;
    let admin_meta = PbMetadata {
        session_token: Some(admin_credential),
        csrf_token: Some(admin_csrf),
        ..meta()
    };
    let confirmation = dispatch(
        &state,
        "IamService/SetRolePermissions",
        &encode(&v1::SetRolePermissionsRequest {
            role_id: "viewer".to_owned(),
            permissions: vec!["user:read".to_owned()],
            expected_revision: 1,
            ..Default::default()
        }),
        &admin_meta,
        now(),
        "req-11",
    )
    .await;
    assert_eq!(error_code(&confirmation), 9); // FAILED_PRECONDITION
    let business = business_error(&confirmation);
    assert_eq!(business.code, 40901);
    assert_eq!(business.msg, "confirmation_required");
    let detail = business.confirmation.expect("confirmation detail");
    assert_ne!(detail.confirmation_token, "");
    assert!(detail.diff.is_some());

    // ── Logout → old credential is UNAUTHENTICATED ───────────────────────
    let logout = dispatch(
        &state,
        "AuthService/Logout",
        &[],
        &viewer_meta,
        now(),
        "req-logout",
    )
    .await;
    assert!(matches!(logout, PbOutcome::Ok(_)), "logout succeeds");

    let after_logout = dispatch(
        &state,
        "AuthService/GetSession",
        &[],
        &session_meta,
        now(),
        "req-after-logout",
    )
    .await;
    assert_eq!(error_code(&after_logout), 16); // UNAUTHENTICATED
    let business = business_error(&after_logout);
    assert_eq!(business.code, 40101);
    assert_eq!(business.msg, "unauthenticated");
}

#[tokio::test]
async fn test_should_replay_pb_rate_limit_with_typed_detail() {
    let (state, _clock) = state_with_rate_limit(2);

    // Exhaust the inherited interface bucket with sessionless StartLogin calls.
    for index in 0..2 {
        let outcome = dispatch(
            &state,
            "AuthService/StartLogin",
            &encode(&v1::StartLoginRequest { purpose: 1 }), // APPLY
            &meta(),
            now(),
            &format!("req-{index}"),
        )
        .await;
        assert!(
            matches!(outcome, PbOutcome::Ok(_)),
            "within-limit call succeeds"
        );
    }

    // The next call is denied with the typed rate-limit detail, before any
    // session or method-specific handling.
    let denied = dispatch(
        &state,
        "AuthService/StartLogin",
        &encode(&v1::StartLoginRequest { purpose: 1 }),
        &meta(),
        now(),
        "req-limit",
    )
    .await;
    assert_eq!(error_code(&denied), 8); // RESOURCE_EXHAUSTED
    let business = business_error(&denied);
    assert_eq!(business.code, 42901);
    assert_eq!(business.msg, "rate_limited");
    assert!(
        business
            .rate_limit
            .is_some_and(|detail| detail.retry_after_seconds.is_some()),
        "rate-limit detail carries a retry window"
    );
}

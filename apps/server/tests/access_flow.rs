//! End-to-end acceptance flow for `WearBase` v0.1 (AC-01..AC-14).
//!
//! Drives the transport-independent service layer over the in-memory store with
//! a frozen clock and the deterministic mock enterprise provider, so the full
//! approval → login → TOTP → IAM → confirmation → logout → rate-limit journey
//! runs without PostgreSQL, Redis, or a live enterprise sandbox.

#![allow(
    clippy::expect_used,
    clippy::unwrap_used,
    reason = "test setup and assertions surface failures directly"
)]

use std::sync::Arc;

use secrecy::ExposeSecret;
use time::OffsetDateTime;
use wearbase_server::{
    domain::{
        ApiError, BusinessCode, EnterpriseProvider, MockEnterpriseProvider, NoopIdentityVerifier,
        Permission, RateLimiter, TotpVerifier,
    },
    proto::admin::v1,
    service::{self, AppConfig, AppState, Clock, FixedClock, Principal},
    store::WriteAuth,
};

/// The frozen test instant: 2030-01-01T00:00:00Z.
const NOW_UNIX: i64 = 1_893_456_000;

fn now() -> OffsetDateTime {
    OffsetDateTime::from_unix_timestamp(NOW_UNIX).expect("valid timestamp")
}

fn state_with_config(config: AppConfig) -> (AppState, Arc<FixedClock>) {
    let clock: Arc<FixedClock> = Arc::new(FixedClock::new(now()));
    let state = AppState::new(
        config,
        Arc::new(MockEnterpriseProvider),
        Arc::clone(&clock) as Arc<dyn Clock>,
    );
    (state, clock)
}

fn test_state(rate_limit: u64) -> (AppState, Arc<FixedClock>) {
    state_with_config(AppConfig {
        enterprise: Some(EnterpriseProvider::Feishu),
        test_identities: true,
        rate_limit,
        ..AppConfig::default()
    })
}

// Legacy confirmation tests opt out of step-up through the protected policy API.
async fn disable_role_permission_step_up(state: &AppState, credential: &str) {
    let principal = principal_for(state, credential).await;
    service::security::set_step_up_policy(
        state,
        &principal,
        credential,
        &v1::SetStepUpPolicyRequest {
            operation: v1::StepUpOperation::SetRolePermissions.into(),
            required: Some(false),
            ttl_seconds: 120,
            expected_revision: 1,
        },
    )
    .await
    .expect("disable role permission step-up for the legacy confirmation fixture");
}

#[allow(
    clippy::too_many_arguments,
    reason = "keeps legacy confirmation cases readable"
)]
async fn set_role_permissions(
    state: &AppState,
    principal: &Principal,
    credential: &str,
    role_id: &str,
    permissions: Vec<String>,
    revision: i64,
    preview: Option<&str>,
    now: OffsetDateTime,
) -> Result<v1::SetRolePermissionsResponse, ApiError> {
    service::iam::set_role_permissions(
        state,
        principal,
        credential,
        &v1::SetRolePermissionsRequest {
            role_id: role_id.to_owned(),
            permissions,
            expected_revision: revision,
            confirmation_token: preview.map(str::to_owned),
            step_up_token: None,
            grant_scope: None,
            rpc_scope: None,
        },
        now,
    )
    .await
}

async fn set_role_permissions_without_preview(
    state: &AppState,
    role_id: &str,
    permissions: Vec<Permission>,
    revision: i64,
    auth: &WriteAuth<'_>,
) -> Result<v1::SetRolePermissionsResponse, ApiError> {
    let config = AppConfig {
        sensitive_confirmation: false,
        ..state.config.clone()
    };
    let limiter = RateLimiter::memory(config.rate_limit, config.rate_window);
    let state = AppState::with_store(
        config,
        Arc::clone(&state.verifier),
        Arc::clone(&state.clock),
        state.store.clone(),
        limiter,
    );
    let principal = Principal {
        user_id: auth.operator_user_id.to_owned(),
        permissions: auth.required.to_vec(),
    };
    let permissions = permissions
        .iter()
        .map(|permission| permission.code().to_owned())
        .collect();
    set_role_permissions(
        &state,
        &principal,
        auth.session_token,
        role_id,
        permissions,
        revision,
        None,
        state.now(),
    )
    .await
}

fn assert_code<T>(result: &Result<T, ApiError>, expected: BusinessCode) {
    let code = result.as_ref().err().map(ApiError::code);
    assert_eq!(code, Some(expected), "expected error code {expected:?}");
}

/// Runs the `StartLogin` → `CompleteEnterpriseLogin` leg and returns the outcome.
async fn complete_login(
    state: &AppState,
    purpose: v1::LoginPurpose,
    code: &str,
    now: OffsetDateTime,
) -> (
    service::auth::StartLoginOutcome,
    v1::CompleteEnterpriseLoginResponse,
) {
    let start = service::auth::start_login(state, purpose, now)
        .await
        .expect("start login");
    let complete = service::auth::complete_enterprise_login(
        state,
        &start.view.state,
        &start.browser_nonce,
        code,
        now,
    )
    .await
    .expect("complete login");
    (start, complete)
}

/// Starts a login for A and returns a first-binding challenge.
async fn login_challenge(state: &AppState) -> String {
    let (_start, complete) =
        complete_login(state, v1::LoginPurpose::Login, "fixture-code", now()).await;
    assert_eq!(complete.totp_binding_required, Some(true));
    complete.challenge.expect("challenge")
}

/// Applies for A and approves with the viewer role, returning the application id.
async fn approve_applicant(state: &AppState) -> String {
    let (_start, complete) =
        complete_login(state, v1::LoginPurpose::Apply, "fixture-code", now()).await;
    let proof = complete.application_proof.expect("proof");
    let applied = service::access::apply(state, &proof, "测试 A", now())
        .await
        .expect("apply");

    let (reviewer_credential, _) = seed_session(state, "admin_reviewer").await;
    let reviewer = principal_for(state, &reviewer_credential).await;
    service::access::review(
        state,
        &reviewer,
        &reviewer_credential,
        &applied.application_id,
        v1::ReviewDecision::Approve,
        Some("viewer"),
        Some("已核对"),
        1,
        None,
        now(),
    )
    .await
    .expect("approve");

    applied.application_id
}

/// Logs A in through the full first-time flow and returns the session credential.
async fn login_as_applicant(state: &AppState) -> (v1::VerifyTotpResponse, String) {
    let challenge = login_challenge(state).await;
    let binding = service::auth::begin_totp_binding(state, &challenge, now())
        .await
        .expect("begin binding");
    let code = TotpVerifier::current_code(&binding.secret, now()).expect("code");
    let issued = service::auth::verify_totp(state, &challenge, &code, now(), "req-test")
        .await
        .expect("verify totp");
    assert_eq!(issued.view.user_id, "uA");
    (issued.view, issued.credential)
}

#[tokio::test]
async fn test_should_read_application_before_and_after_the_proofs_single_submission() {
    let (state, _clock) = test_state(1000);
    let (_start, complete) =
        complete_login(&state, v1::LoginPurpose::Apply, "fixture-code", now()).await;
    let proof = complete.application_proof.expect("application proof");

    // The browser checks the applicant's status immediately after the callback.
    let before = service::access::get_application(&state, None, Some(&proof), None, now()).await;
    assert_code(&before, BusinessCode::NotFound);

    let applied = service::access::apply(&state, &proof, "测试 A", now())
        .await
        .expect("apply");
    assert_eq!(applied.status, v1::ApplicationStatus::Pending as i32);

    let stored = service::access::get_application(&state, None, Some(&proof), None, now())
        .await
        .expect("read the submitted application using the same proof");
    assert_eq!(stored.application_id, applied.application_id);
    assert_eq!(stored.status, v1::ApplicationStatus::Pending as i32);
    let repeated = service::access::apply(&state, &proof, "测试 A", now()).await;
    assert_code(&repeated, BusinessCode::Unauthenticated);
    let expired = service::access::get_application(
        &state,
        None,
        Some(&proof),
        None,
        now() + state.config.proof_ttl,
    )
    .await;
    assert_code(&expired, BusinessCode::Unauthenticated);
}

#[tokio::test]
async fn test_should_run_approval_login_and_iam_flow() {
    let (state, _clock) = test_state(1000);

    // ── AC-01: A applies and reads PENDING, idempotently ────────────────
    let (_start, complete) =
        complete_login(&state, v1::LoginPurpose::Apply, "fixture-code", now()).await;
    let proof = complete.application_proof.expect("application proof");
    assert_eq!(complete.display_name, "测试 A");

    let applied = service::access::apply(&state, &proof, "测试 A", now())
        .await
        .expect("apply");
    assert_eq!(applied.status, v1::ApplicationStatus::Pending as i32);

    // Duplicate pending application is idempotent (same id).
    let (_start2, complete2) =
        complete_login(&state, v1::LoginPurpose::Apply, "fixture-code", now()).await;
    let proof2 = complete2.application_proof.expect("proof");
    let again = service::access::apply(&state, &proof2, "测试 A", now())
        .await
        .expect("apply again");
    assert_eq!(again.application_id, applied.application_id);

    // AC-02: pending login is refused before approval.
    let start3 = service::auth::start_login(&state, v1::LoginPurpose::Login, now())
        .await
        .expect("start login");
    let pending_login = service::auth::complete_enterprise_login(
        &state,
        &start3.view.state,
        &start3.browser_nonce,
        "fixture-code",
        now(),
    )
    .await;
    assert_code(&pending_login, BusinessCode::ApplicationNotApproved);

    // ── AC-03: reviewer approves with the viewer role ───────────────────
    let (reviewer_credential, _) = seed_session(&state, "admin_reviewer").await;
    let reviewer = principal_for(&state, &reviewer_credential).await;

    let application = service::access::get_application(
        &state,
        Some(&applied.application_id),
        None,
        Some(&reviewer),
        now(),
    )
    .await
    .expect("reviewer reads application");
    assert_eq!(application.status, v1::ApplicationStatus::Pending as i32);

    let approval = service::access::review(
        &state,
        &reviewer,
        &reviewer_credential,
        &applied.application_id,
        v1::ReviewDecision::Approve,
        Some("viewer"),
        Some("已核对"),
        1,
        None,
        now(),
    )
    .await
    .expect("approve");
    assert!(approval.role_assigned);
    assert_eq!(approval.status, v1::ApplicationStatus::Approved as i32);
    assert_eq!(approval.revision, 2);

    // ── AC-04/05/06: first login binds TOTP; wrong code rejected ─────────
    let challenge = login_challenge(&state).await;
    let binding = service::auth::begin_totp_binding(&state, &challenge, now())
        .await
        .expect("begin binding");
    assert!(binding.secret.len() >= 32);

    // Wrong code does not bind and issues no session.
    let wrong = service::auth::verify_totp(&state, &challenge, "000000", now(), "req-test").await;
    assert_code(&wrong, BusinessCode::InvalidTotpCode);

    // AC-07: viewer reads the user list after a valid code.
    let code = TotpVerifier::current_code(&binding.secret, now()).expect("code");
    let issued = service::auth::verify_totp(&state, &challenge, &code, now(), "req-test")
        .await
        .expect("verify totp");
    assert_eq!(issued.view.user_id, "uA");
    assert_eq!(issued.view.permissions, vec!["user:read"]);

    // The challenge is single-use.
    let replay = service::auth::verify_totp(&state, &challenge, &code, now(), "req-test").await;
    assert_code(&replay, BusinessCode::ChallengeExpired);

    let viewer = Principal {
        user_id: "uA".to_owned(),
        permissions: vec![Permission::UserRead],
    };
    let users = service::iam::list_users(&state, &viewer, 20, "")
        .await
        .expect("list users");
    assert!(users.items.iter().any(|user| user.user_id == "uA"));

    // AC-08: viewer cannot write role permissions.
    let forbidden = set_role_permissions(
        &state,
        &viewer,
        "no-session",
        "viewer",
        vec![],
        1,
        None,
        now(),
    )
    .await;
    assert_code(&forbidden, BusinessCode::PermissionDenied);
}

#[tokio::test]
async fn test_should_gate_sensitive_writes_with_confirmation() {
    let (state, _clock) = test_state(1000);
    let (admin_credential, _) = seed_session(&state, "admin").await;
    disable_role_permission_step_up(&state, &admin_credential).await;
    let admin = principal_for(&state, &admin_credential).await;

    // First write triggers a confirmation request.
    let target = vec!["user:read".to_owned(), "role:read".to_owned()];
    let first = set_role_permissions(
        &state,
        &admin,
        &admin_credential,
        "viewer",
        target.clone(),
        1,
        None,
        now(),
    )
    .await;
    assert_code(&first, BusinessCode::ConfirmationRequired);
    let data = first
        .expect_err("confirmation error")
        .data()
        .expect("data")
        .clone();
    let token = data
        .get("confirmationToken")
        .and_then(serde_json::Value::as_str)
        .expect("token")
        .to_owned();

    // Confirming applies the change exactly once.
    let confirmed = set_role_permissions(
        &state,
        &admin,
        &admin_credential,
        "viewer",
        target.clone(),
        1,
        Some(&token),
        now(),
    )
    .await
    .expect("confirmed write");
    assert_eq!(confirmed.revision, 2);
    assert_eq!(confirmed.permissions, target);

    // Reusing the consumed token is rejected.
    let reuse = set_role_permissions(
        &state,
        &admin,
        &admin_credential,
        "viewer",
        target.clone(),
        2,
        Some(&token),
        now(),
    )
    .await;
    assert_code(&reuse, BusinessCode::ConfirmationRequired);

    // A stale revision is detected at preview time (before issuing a new token).
    let stale_write = set_role_permissions(
        &state,
        &admin,
        &admin_credential,
        "viewer",
        vec!["user:read".to_owned()],
        1,
        None,
        now(),
    )
    .await;
    assert_code(&stale_write, BusinessCode::RevisionConflict);
}

#[tokio::test]
async fn test_should_logout_and_reauthenticate_without_rebinding() {
    let (state, clock) = test_state(1000);
    approve_applicant(&state).await;
    let (_view, credential) = login_as_applicant(&state).await;

    // AC-10: after logout the old credential is rejected.
    service::auth::logout(&state, &credential)
        .await
        .expect("logout");
    let after_logout = service::auth::get_session(&state, &credential, now()).await;
    assert_code(&after_logout, BusinessCode::Unauthenticated);

    // AC-11: re-login skips binding and verifies TOTP directly. Advance past
    // the previous time step so the replay guard accepts a fresh code.
    clock.advance(time::Duration::seconds(60));
    let advanced = state.now();

    let (_start, complete) =
        complete_login(&state, v1::LoginPurpose::Login, "fixture-code", advanced).await;
    assert_eq!(complete.totp_binding_required, Some(false));
    let challenge = complete.challenge.expect("challenge");

    let wrong =
        service::auth::verify_totp(&state, &challenge, "000000", advanced, "req-test").await;
    assert_code(&wrong, BusinessCode::InvalidTotpCode);

    let binding = state
        .store
        .totp_binding("uA")
        .await
        .expect("totp binding query")
        .expect("active binding");
    let code = TotpVerifier::current_code(binding.secret.expose_secret(), advanced).expect("code");
    let issued = service::auth::verify_totp(&state, &challenge, &code, advanced, "req-test")
        .await
        .expect("verify");
    assert_eq!(issued.view.user_id, "uA");
}

#[tokio::test]
async fn test_should_distinguish_expired_session_from_unknown_credential() {
    let (state, clock) = test_state(1000);
    let (credential, _) = seed_session(&state, "admin").await;

    // An unknown credential is `unauthenticated`.
    let unknown = service::auth::get_session(&state, "missing-token", now()).await;
    assert_code(&unknown, BusinessCode::Unauthenticated);

    // An expired credential is `session_expired` and is revoked.
    clock.advance(state.config.session_ttl + time::Duration::seconds(1));
    let expired = service::auth::get_session(&state, &credential, state.now()).await;
    assert_code(&expired, BusinessCode::SessionExpired);
    assert!(
        state
            .store
            .session(&credential, state.now())
            .await
            .expect("session query")
            .is_none()
    );
}

#[tokio::test]
async fn test_should_rate_limit_the_single_app_bucket() {
    let (state, clock) = test_state(3);

    for _ in 0..3 {
        let decision = state
            .ratelimiter
            .check("wearbase.admin.v1", state.now())
            .await
            .expect("within-limit check");
        assert!(decision.allowed, "expected within limit");
    }
    let exceeded = state
        .ratelimiter
        .check("wearbase.admin.v1", state.now())
        .await
        .expect("exceeded check");
    assert!(!exceeded.allowed, "expected the window to be exhausted");
    assert!(exceeded.retry_after_seconds.is_some());

    // AC-13: after the window elapses, a normal request is allowed again.
    clock.advance(time::Duration::seconds(61));
    let recovered = state
        .ratelimiter
        .check("wearbase.admin.v1", state.now())
        .await
        .expect("recovered check");
    assert!(recovered.allowed);
}

#[tokio::test]
async fn test_should_map_business_codes_to_http_and_rpc_status() {
    // AC-14: the fixed business-code → HTTP/PB mapping stays stable.
    assert_eq!(BusinessCode::Unauthenticated.http_status(), 401);
    assert_eq!(BusinessCode::InvalidTotpCode.http_status(), 401);
    assert_eq!(BusinessCode::PermissionDenied.http_status(), 403);
    assert_eq!(BusinessCode::ApplicationNotApproved.http_status(), 403);
    assert_eq!(BusinessCode::NotFound.http_status(), 404);
    assert_eq!(BusinessCode::ConfirmationRequired.http_status(), 409);
    assert_eq!(BusinessCode::RevisionConflict.http_status(), 409);
    assert_eq!(BusinessCode::RateLimited.http_status(), 429);
    assert_eq!(BusinessCode::InternalError.http_status(), 500);
    assert_eq!(BusinessCode::ServiceUnavailable.http_status(), 503);

    assert_eq!(BusinessCode::Unauthenticated.rpc_code(), 16); // UNAUTHENTICATED
    assert_eq!(BusinessCode::PermissionDenied.rpc_code(), 7); // PERMISSION_DENIED
    assert_eq!(BusinessCode::RateLimited.rpc_code(), 8); // RESOURCE_EXHAUSTED
    assert_eq!(BusinessCode::ConfirmationRequired.rpc_code(), 9); // FAILED_PRECONDITION
    assert_eq!(BusinessCode::RevisionConflict.rpc_code(), 10); // ABORTED
    assert_eq!(BusinessCode::ServiceUnavailable.rpc_code(), 14); // UNAVAILABLE

    assert_eq!(BusinessCode::Unauthenticated.msg(), "unauthenticated");
    assert_eq!(BusinessCode::PermissionDenied.msg(), "permission_denied");
    assert_eq!(BusinessCode::RateLimited.msg(), "rate_limited");
}

#[tokio::test]
async fn test_should_fail_closed_when_auth_is_disabled() {
    let clock: Arc<FixedClock> = Arc::new(FixedClock::new(now()));
    let disabled = AppState::new(
        AppConfig::default(),
        Arc::new(MockEnterpriseProvider),
        Arc::clone(&clock) as Arc<dyn Clock>,
    );
    assert_code(
        &service::auth::start_login(&disabled, v1::LoginPurpose::Apply, now()).await,
        BusinessCode::ServiceUnavailable,
    );

    // A real channel without the test verifier is also fail-closed in v0.1.
    let real = AppState::new(
        AppConfig {
            enterprise: Some(EnterpriseProvider::Feishu),
            test_identities: false,
            ..AppConfig::default()
        },
        Arc::new(NoopIdentityVerifier),
        Arc::clone(&clock) as Arc<dyn Clock>,
    );
    assert_code(
        &service::auth::start_login(&real, v1::LoginPurpose::Apply, now()).await,
        BusinessCode::ServiceUnavailable,
    );
}

#[tokio::test]
async fn test_should_bind_login_state_to_browser_nonce() {
    let (state, _clock) = test_state(1000);
    let start = service::auth::start_login(&state, v1::LoginPurpose::Apply, now())
        .await
        .expect("start");
    let wrong = service::auth::complete_enterprise_login(
        &state,
        &start.view.state,
        "another-browser",
        "fixture-code",
        now(),
    )
    .await;
    assert_code(&wrong, BusinessCode::ChallengeExpired);
}

#[tokio::test]
async fn test_should_apply_live_rbac_after_role_revocation() {
    let (state, _clock) = test_state(1000);
    let (credential, _) = seed_session(&state, "admin").await;
    disable_role_permission_step_up(&state, &credential).await;
    let session = state
        .store
        .session(&credential, now())
        .await
        .expect("session query")
        .expect("session");
    assert!(
        session
            .permissions
            .contains(&Permission::RolePermissionWrite)
    );

    // Narrow the admin role so the live permission resolution no longer grants
    // the write permission, even though the session snapshot still has it.
    let required = [Permission::RolePermissionWrite];
    let auth = WriteAuth {
        session_token: &credential,
        operator_user_id: "admin",
        required: &required,
    };
    set_role_permissions_without_preview(
        &state,
        "admin",
        vec![
            Permission::UserRead,
            Permission::SecurityPolicyManage,
            Permission::AuditRead,
        ],
        1,
        &auth,
    )
    .await
    .expect("narrow admin role");

    let principal = service::resolve_principal(&state, &session)
        .await
        .expect("permissions");
    assert!(!principal.can(Permission::RolePermissionWrite));

    let denied = set_role_permissions(
        &state,
        &principal,
        &credential,
        "viewer",
        vec![],
        1,
        None,
        now(),
    )
    .await;
    assert_code(&denied, BusinessCode::PermissionDenied);
}

#[tokio::test]
async fn test_should_require_assign_permission_when_review_grants_role() {
    let (state, _clock) = test_state(1000);
    let (_start, complete) =
        complete_login(&state, v1::LoginPurpose::Apply, "fixture-code", now()).await;
    let proof = complete.application_proof.expect("proof");
    let applied = service::access::apply(&state, &proof, "测试 A", now())
        .await
        .expect("apply");

    // Narrow the reviewer role to drop `user:role:assign` while keeping
    // `access:review`, so the reviewer is a real, session-bound user.
    let (admin_credential, _) = seed_session(&state, "admin").await;
    disable_role_permission_step_up(&state, &admin_credential).await;
    let admin_required = [Permission::RolePermissionWrite];
    let admin_auth = WriteAuth {
        session_token: &admin_credential,
        operator_user_id: "admin",
        required: &admin_required,
    };
    set_role_permissions_without_preview(
        &state,
        "reviewer",
        vec![
            Permission::AccessReview,
            Permission::UserRead,
            Permission::RoleRead,
        ],
        1,
        &admin_auth,
    )
    .await
    .expect("narrow reviewer role");

    let (reviewer_credential, _) = seed_session(&state, "admin_reviewer").await;
    let reviewer = principal_for(&state, &reviewer_credential).await;

    // The reviewer holds `access:review` but not `user:role:assign`.
    let denied = service::access::review(
        &state,
        &reviewer,
        &reviewer_credential,
        &applied.application_id,
        v1::ReviewDecision::Approve,
        Some("viewer"),
        None,
        1,
        None,
        now(),
    )
    .await;
    assert_code(&denied, BusinessCode::PermissionDenied);

    // The same reviewer can still approve without granting a role.
    let ok = service::access::review(
        &state,
        &reviewer,
        &reviewer_credential,
        &applied.application_id,
        v1::ReviewDecision::Approve,
        None,
        None,
        1,
        None,
        now(),
    )
    .await
    .expect("approve without role");
    assert!(!ok.role_assigned);
}

#[tokio::test]
async fn test_should_deny_granting_role_without_held_permissions() {
    let (state, _clock) = test_state(1000);
    let (_start, complete) =
        complete_login(&state, v1::LoginPurpose::Apply, "fixture-code", now()).await;
    let proof = complete.application_proof.expect("proof");
    let applied = service::access::apply(&state, &proof, "测试 A", now())
        .await
        .expect("apply");

    let (credential, _) = seed_session(&state, "admin_reviewer").await;
    let reviewer = principal_for(&state, &credential).await;

    // The admin role carries permissions the reviewer does not hold.
    let denied = service::access::review(
        &state,
        &reviewer,
        &credential,
        &applied.application_id,
        v1::ReviewDecision::Approve,
        Some("admin"),
        None,
        1,
        None,
        now(),
    )
    .await;
    assert_code(&denied, BusinessCode::PermissionDenied);

    // The viewer role is within the reviewer's grantable scope.
    let ok = service::access::review(
        &state,
        &reviewer,
        &credential,
        &applied.application_id,
        v1::ReviewDecision::Approve,
        Some("viewer"),
        None,
        1,
        None,
        now(),
    )
    .await
    .expect("grant viewer");
    assert!(ok.role_assigned);
}

#[tokio::test]
async fn test_should_reject_a_second_first_binding_challenge() {
    let (state, _clock) = test_state(1000);
    approve_applicant(&state).await;

    // Two challenges issued before any binding both require first binding.
    let first_challenge = login_challenge(&state).await;
    let second_challenge = login_challenge(&state).await;

    let first_binding = service::auth::begin_totp_binding(&state, &first_challenge, now())
        .await
        .expect("begin first");
    let first_code = TotpVerifier::current_code(&first_binding.secret, now()).expect("code");
    service::auth::verify_totp(&state, &first_challenge, &first_code, now(), "req-test")
        .await
        .expect("bind first");

    // The second challenge must not overwrite the completed binding.
    let second_binding = service::auth::begin_totp_binding(&state, &second_challenge, now())
        .await
        .expect("begin second");
    let second_code = TotpVerifier::current_code(&second_binding.secret, now()).expect("code");
    let rejected =
        service::auth::verify_totp(&state, &second_challenge, &second_code, now(), "req-test")
            .await;
    assert_code(&rejected, BusinessCode::ChallengeExpired);
}

#[tokio::test]
async fn test_should_bind_confirmation_to_issuing_session() {
    let (state, _clock) = test_state(1000);
    let (admin_a, _) = seed_session(&state, "admin").await;
    disable_role_permission_step_up(&state, &admin_a).await;
    let (admin_b, _) = seed_session(&state, "admin").await;
    let admin = principal_for(&state, &admin_a).await;

    let target = vec!["user:read".to_owned(), "role:read".to_owned()];
    let first = set_role_permissions(
        &state,
        &admin,
        &admin_a,
        "viewer",
        target.clone(),
        1,
        None,
        now(),
    )
    .await;
    let data = first
        .expect_err("confirmation")
        .data()
        .expect("data")
        .clone();
    let token = data
        .get("confirmationToken")
        .and_then(serde_json::Value::as_str)
        .expect("token")
        .to_owned();

    // Confirming from a different session is rejected and consumes nothing.
    let other = set_role_permissions(
        &state,
        &admin,
        &admin_b,
        "viewer",
        target.clone(),
        1,
        Some(&token),
        now(),
    )
    .await;
    assert_code(&other, BusinessCode::ConfirmationRequired);

    // The original session can still confirm.
    let confirmed = set_role_permissions(
        &state,
        &admin,
        &admin_a,
        "viewer",
        target.clone(),
        1,
        Some(&token),
        now(),
    )
    .await
    .expect("confirmed");
    assert_eq!(confirmed.revision, 2);
}

#[tokio::test]
async fn test_should_require_reconfirmation_on_review_note_change() {
    let config = AppConfig {
        enterprise: Some(EnterpriseProvider::Feishu),
        test_identities: true,
        review_confirmation: true,
        ..AppConfig::default()
    };
    let (state, _clock) = state_with_config(config);

    let (_start, complete) =
        complete_login(&state, v1::LoginPurpose::Apply, "fixture-code", now()).await;
    let proof = complete.application_proof.expect("proof");
    let applied = service::access::apply(&state, &proof, "测试 A", now())
        .await
        .expect("apply");

    let (credential, _) = seed_session(&state, "admin_reviewer").await;
    let reviewer = principal_for(&state, &credential).await;

    let preview = service::access::review(
        &state,
        &reviewer,
        &credential,
        &applied.application_id,
        v1::ReviewDecision::Approve,
        Some("viewer"),
        Some("note A"),
        1,
        None,
        now(),
    )
    .await;
    let data = preview.expect_err("preview").data().expect("data").clone();
    let token = data
        .get("confirmationToken")
        .and_then(serde_json::Value::as_str)
        .expect("token")
        .to_owned();

    // Changing the note invalidates the previously issued confirmation.
    let changed = service::access::review(
        &state,
        &reviewer,
        &credential,
        &applied.application_id,
        v1::ReviewDecision::Approve,
        Some("viewer"),
        Some("note B"),
        1,
        Some(&token),
        now(),
    )
    .await;
    assert_code(&changed, BusinessCode::ConfirmationRequired);

    // Confirming with the exact previewed change succeeds.
    let confirmed = service::access::review(
        &state,
        &reviewer,
        &credential,
        &applied.application_id,
        v1::ReviewDecision::Approve,
        Some("viewer"),
        Some("note A"),
        1,
        Some(&token),
        now(),
    )
    .await
    .expect("confirm");
    assert!(confirmed.role_assigned);
}

#[tokio::test]
async fn test_should_reject_review_of_terminal_application() {
    let (state, _clock) = test_state(1000);
    let application_id = approve_applicant(&state).await;

    let (reviewer_credential, _) = seed_session(&state, "admin_reviewer").await;
    let reviewer = principal_for(&state, &reviewer_credential).await;

    // The application is APPROVED (revision 2). A second decision, whether
    // another approval or a late rejection, is a terminal-state conflict.
    let re_approve = service::access::review(
        &state,
        &reviewer,
        &reviewer_credential,
        &application_id,
        v1::ReviewDecision::Approve,
        None,
        None,
        2,
        None,
        now(),
    )
    .await;
    assert_code(&re_approve, BusinessCode::RevisionConflict);

    let re_reject = service::access::review(
        &state,
        &reviewer,
        &reviewer_credential,
        &application_id,
        v1::ReviewDecision::Reject,
        None,
        None,
        2,
        None,
        now(),
    )
    .await;
    assert_code(&re_reject, BusinessCode::RevisionConflict);

    // Admission survives the rejected re-review: the user can still log in.
    let challenge = login_challenge(&state).await;
    assert_ne!(challenge.as_str(), "");
}

#[tokio::test]
async fn test_should_block_login_after_rejection_and_allow_reapply() {
    let (state, _clock) = test_state(1000);

    let (_start, complete) =
        complete_login(&state, v1::LoginPurpose::Apply, "fixture-code", now()).await;
    let proof = complete.application_proof.expect("proof");
    let applied = service::access::apply(&state, &proof, "测试 A", now())
        .await
        .expect("apply");

    let (credential, _) = seed_session(&state, "admin_reviewer").await;
    let reviewer = principal_for(&state, &credential).await;
    service::access::review(
        &state,
        &reviewer,
        &credential,
        &applied.application_id,
        v1::ReviewDecision::Reject,
        None,
        None,
        1,
        None,
        now(),
    )
    .await
    .expect("reject");

    // A rejected applicant has no admission and cannot obtain a login challenge.
    let start = service::auth::start_login(&state, v1::LoginPurpose::Login, now())
        .await
        .expect("start login");
    let login = service::auth::complete_enterprise_login(
        &state,
        &start.view.state,
        &start.browser_nonce,
        "fixture-code",
        now(),
    )
    .await;
    assert_code(&login, BusinessCode::ApplicationNotApproved);

    // The rejected applicant may submit a fresh application, which is a new
    // PENDING record rather than a revival of the terminal one.
    let (_start2, complete2) =
        complete_login(&state, v1::LoginPurpose::Apply, "fixture-code", now()).await;
    let proof2 = complete2.application_proof.expect("proof");
    let reapplied = service::access::apply(&state, &proof2, "测试 A", now())
        .await
        .expect("reapply");
    assert_eq!(reapplied.status, v1::ApplicationStatus::Pending as i32);
    assert_ne!(reapplied.application_id, applied.application_id);
}

#[tokio::test]
async fn test_should_deny_assign_role_outside_grantable_scope() {
    let (state, _clock) = test_state(1000);
    approve_applicant(&state).await;

    let (credential, _) = seed_session(&state, "admin_reviewer").await;
    let reviewer = principal_for(&state, &credential).await;

    // The reviewer holds `user:role:assign` but not the admin role's permission
    // set, so granting the admin role must be refused.
    let denied = service::iam::assign_role(
        &state,
        &reviewer,
        &credential,
        &v1::AssignRoleRequest {
            user_id: "uA".into(),
            role_id: "admin".into(),
            expected_revision: 2,
            confirmation_token: None,
            step_up_token: None,
        },
        now(),
    )
    .await;
    assert_code(&denied, BusinessCode::PermissionDenied);

    // An unknown role is a not-found error surfaced before any confirmation.
    let unknown = service::iam::assign_role(
        &state,
        &reviewer,
        &credential,
        &v1::AssignRoleRequest {
            user_id: "uA".into(),
            role_id: "missing-role".into(),
            expected_revision: 2,
            confirmation_token: None,
            step_up_token: None,
        },
        now(),
    )
    .await;
    assert_code(&unknown, BusinessCode::NotFound);
}

#[tokio::test]
async fn test_should_paginate_users_with_cursor() {
    let (state, _clock) = test_state(1000);
    let (credential, _) = seed_session(&state, "admin").await;
    let principal = principal_for(&state, &credential).await;

    let first = service::iam::list_users(&state, &principal, 1, "")
        .await
        .expect("page 1");
    assert_eq!(first.items.len(), 1);
    assert_eq!(first.next_page_token, "1");

    let second = service::iam::list_users(&state, &principal, 1, &first.next_page_token)
        .await
        .expect("page 2");
    assert_eq!(second.items.len(), 1);
    assert_eq!(second.next_page_token, "");

    let past_end = service::iam::list_users(&state, &principal, 1, "2")
        .await
        .expect("past end");
    assert_eq!(past_end.items, []);
    assert_eq!(past_end.next_page_token, "");
    // An invalid cursor is a field error.
    let bad = service::iam::list_users(&state, &principal, 1, "not-a-number").await;
    assert_code(&bad, BusinessCode::InvalidField);
}

#[test]
fn test_should_serialize_empty_list_as_empty_array() {
    // The transport serializes the items field directly, so an empty page must
    // emit `[]` (never `null` or an omitted key).
    let response = v1::ListUsersResponse {
        items: vec![],
        next_page_token: String::new(),
    };
    let value = serde_json::to_value(&response.items).expect("serialize items");
    assert_eq!(value, serde_json::json!([]));
}

#[tokio::test]
async fn test_should_refuse_sensitive_write_with_revoked_session() {
    // B1: a session revoked after the transport resolved it must not be able to
    // commit a sensitive write.
    let (state, _clock) = test_state(1000);
    let (credential, _) = seed_session(&state, "admin").await;

    let required = [Permission::RolePermissionWrite];
    let auth = WriteAuth {
        session_token: &credential,
        operator_user_id: "admin",
        required: &required,
    };

    state
        .store
        .revoke_session(&credential)
        .await
        .expect("revoke");

    let denied = set_role_permissions_without_preview(
        &state,
        "viewer",
        vec![Permission::UserRead],
        1,
        &auth,
    )
    .await;
    assert_code(&denied, BusinessCode::Unauthenticated);
}

#[tokio::test]
async fn test_should_refuse_sensitive_write_with_revoked_permission() {
    // B1: a role narrowed after the transport resolved the operator must not be
    // able to commit a write the operator no longer has permission for.
    let (state, _clock) = test_state(1000);
    let (credential, _) = seed_session(&state, "admin").await;
    disable_role_permission_step_up(&state, &credential).await;

    let required = [Permission::RolePermissionWrite];
    let auth = WriteAuth {
        session_token: &credential,
        operator_user_id: "admin",
        required: &required,
    };

    // Narrow the admin role to drop the write permission (this call is itself
    // authorized while the operator is still fully privileged).
    set_role_permissions_without_preview(
        &state,
        "admin",
        vec![
            Permission::UserRead,
            Permission::SecurityPolicyManage,
            Permission::AuditRead,
        ],
        1,
        &auth,
    )
    .await
    .expect("narrow admin role");

    // The same auth, captured before the narrowing, must now be refused.
    let denied = set_role_permissions_without_preview(
        &state,
        "viewer",
        vec![Permission::UserRead],
        1,
        &auth,
    )
    .await;
    assert_code(&denied, BusinessCode::PermissionDenied);
}

#[tokio::test]
async fn test_should_refuse_review_with_revoked_session() {
    // B1 covers the review path as well: a logout between preview and commit must
    // not let the decision land.
    let (state, _clock) = test_state(1000);
    let (_start, complete) =
        complete_login(&state, v1::LoginPurpose::Apply, "fixture-code", now()).await;
    let proof = complete.application_proof.expect("proof");
    let applied = service::access::apply(&state, &proof, "测试 A", now())
        .await
        .expect("apply");

    let (credential, _) = seed_session(&state, "admin_reviewer").await;
    let required = [Permission::AccessReview];
    let auth = WriteAuth {
        session_token: &credential,
        operator_user_id: "admin_reviewer",
        required: &required,
    };

    state
        .store
        .revoke_session(&credential)
        .await
        .expect("revoke");

    let denied = state
        .store
        .review(
            &applied.application_id,
            v1::ReviewDecision::Approve,
            Some("viewer"),
            None,
            1,
            &auth,
            None,
            now(),
        )
        .await;
    assert_code(&denied, BusinessCode::Unauthenticated);
}

#[tokio::test]
async fn test_should_issue_exactly_one_session_per_challenge_across_time_steps() {
    // B2: the same challenge must only ever issue one session, even when two
    // different (both valid) time steps are presented.
    let (state, clock) = test_state(1000);
    approve_applicant(&state).await;
    let challenge = login_challenge(&state).await;
    let binding = service::auth::begin_totp_binding(&state, &challenge, now())
        .await
        .expect("begin binding");
    let code = TotpVerifier::current_code(&binding.secret, now()).expect("code");
    let issued = service::auth::verify_totp(&state, &challenge, &code, now(), "req-test")
        .await
        .expect("verify totp");
    assert_eq!(issued.view.user_id, "uA");

    // Advance into the next valid time step; the consumed challenge must refuse
    // the fresh (valid) code rather than issuing a second session.
    clock.advance(time::Duration::seconds(30));
    let next = TotpVerifier::current_code(&binding.secret, state.now()).expect("code");
    let replay =
        service::auth::verify_totp(&state, &challenge, &next, state.now(), "req-test").await;
    assert_code(&replay, BusinessCode::ChallengeExpired);
}

#[tokio::test]
async fn test_should_return_recoverable_confirmation_on_invalid_token() {
    // B3: an invalid/expired confirmation token writes nothing but must return a
    // full 40901 recovery payload (fresh token + expiry + diff), not a bare
    // confirmation_required without data.
    let (state, _clock) = test_state(1000);
    let (admin_credential, _) = seed_session(&state, "admin").await;
    disable_role_permission_step_up(&state, &admin_credential).await;
    let admin = principal_for(&state, &admin_credential).await;

    let target = vec!["user:read".to_owned(), "role:read".to_owned()];
    let first = set_role_permissions(
        &state,
        &admin,
        &admin_credential,
        "viewer",
        target.clone(),
        1,
        None,
        now(),
    )
    .await;
    assert_code(&first, BusinessCode::ConfirmationRequired);
    let first_token = first
        .expect_err("preview")
        .data()
        .and_then(|data| data.get("confirmationToken"))
        .and_then(serde_json::Value::as_str)
        .expect("token")
        .to_owned();

    let invalid = set_role_permissions(
        &state,
        &admin,
        &admin_credential,
        "viewer",
        target.clone(),
        1,
        Some("invalid-token"),
        now(),
    )
    .await;
    assert_code(&invalid, BusinessCode::ConfirmationRequired);
    let recovered = invalid
        .expect_err("recoverable")
        .data()
        .expect("data")
        .clone();
    let fresh_token = recovered
        .get("confirmationToken")
        .and_then(serde_json::Value::as_str)
        .expect("fresh token")
        .to_owned();
    assert!(recovered.get("expiresAt").is_some(), "must carry expiry");
    assert!(recovered.get("diff").is_some(), "must carry visible diff");
    assert_ne!(
        fresh_token, first_token,
        "a fresh token replaces the invalid one"
    );

    // The freshly issued token is usable for the exact previewed change.
    let confirmed = set_role_permissions(
        &state,
        &admin,
        &admin_credential,
        "viewer",
        target,
        1,
        Some(&fresh_token),
        now(),
    )
    .await
    .expect("confirmed");
    assert_eq!(confirmed.revision, 2);
}

#[tokio::test]
async fn test_should_return_recoverable_confirmation_on_invalid_assign_role_token() {
    // B3: an invalid token on the assignment path writes nothing but returns a
    // full 40901 recovery payload with a fresh token, expiry, and diff.
    let (state, _clock) = test_state(1000);
    approve_applicant(&state).await;
    let (credential, _) = seed_session(&state, "admin").await;
    let admin = principal_for(&state, &credential).await;

    let first = service::iam::assign_role(
        &state,
        &admin,
        &credential,
        &v1::AssignRoleRequest {
            user_id: "uA".into(),
            role_id: "reviewer".into(),
            expected_revision: 2,
            confirmation_token: None,
            step_up_token: None,
        },
        now(),
    )
    .await;
    assert_code(&first, BusinessCode::ConfirmationRequired);
    let first_token = first
        .expect_err("preview")
        .data()
        .and_then(|data| data.get("confirmationToken"))
        .and_then(serde_json::Value::as_str)
        .expect("token")
        .to_owned();

    let invalid = service::iam::assign_role(
        &state,
        &admin,
        &credential,
        &v1::AssignRoleRequest {
            user_id: "uA".into(),
            role_id: "reviewer".into(),
            expected_revision: 2,
            confirmation_token: Some("invalid-token".to_owned()),
            step_up_token: None,
        },
        now(),
    )
    .await;
    assert_code(&invalid, BusinessCode::ConfirmationRequired);
    let recovered = invalid
        .expect_err("recoverable")
        .data()
        .expect("data")
        .clone();
    let fresh_token = recovered
        .get("confirmationToken")
        .and_then(serde_json::Value::as_str)
        .expect("fresh token")
        .to_owned();
    assert!(recovered.get("expiresAt").is_some(), "must carry expiry");
    assert!(recovered.get("diff").is_some(), "must carry visible diff");
    assert_ne!(
        fresh_token, first_token,
        "a fresh token replaces the invalid one"
    );
}

#[tokio::test]
async fn test_should_return_recoverable_confirmation_on_invalid_review_token() {
    // B3: the review recovery path (when review confirmation is enabled) also
    // returns a fresh 40901 preview for an invalid token.
    let config = AppConfig {
        enterprise: Some(EnterpriseProvider::Feishu),
        test_identities: true,
        review_confirmation: true,
        ..AppConfig::default()
    };
    let (state, _clock) = state_with_config(config);

    let (_start, complete) =
        complete_login(&state, v1::LoginPurpose::Apply, "fixture-code", now()).await;
    let proof = complete.application_proof.expect("proof");
    let applied = service::access::apply(&state, &proof, "测试 A", now())
        .await
        .expect("apply");

    let (credential, _) = seed_session(&state, "admin_reviewer").await;
    let reviewer = principal_for(&state, &credential).await;

    let preview = service::access::review(
        &state,
        &reviewer,
        &credential,
        &applied.application_id,
        v1::ReviewDecision::Approve,
        Some("viewer"),
        None,
        1,
        None,
        now(),
    )
    .await;
    assert_code(&preview, BusinessCode::ConfirmationRequired);
    let first_token = preview
        .expect_err("preview")
        .data()
        .and_then(|data| data.get("confirmationToken"))
        .and_then(serde_json::Value::as_str)
        .expect("token")
        .to_owned();

    let invalid = service::access::review(
        &state,
        &reviewer,
        &credential,
        &applied.application_id,
        v1::ReviewDecision::Approve,
        Some("viewer"),
        None,
        1,
        Some("invalid-token"),
        now(),
    )
    .await;
    assert_code(&invalid, BusinessCode::ConfirmationRequired);
    let recovered = invalid
        .expect_err("recoverable")
        .data()
        .expect("data")
        .clone();
    let fresh_token = recovered
        .get("confirmationToken")
        .and_then(serde_json::Value::as_str)
        .expect("fresh token")
        .to_owned();
    assert!(recovered.get("expiresAt").is_some(), "must carry expiry");
    assert!(recovered.get("diff").is_some(), "must carry visible diff");
    assert_ne!(
        fresh_token, first_token,
        "a fresh token replaces the invalid one"
    );
}

#[tokio::test]
async fn test_should_return_revision_conflict_when_target_version_changed() {
    // B3: when the target role's revision has moved on, a stale confirmation
    // must yield 40902 and must not write.
    let (state, _clock) = test_state(1000);
    let (credential, _) = seed_session(&state, "admin").await;
    disable_role_permission_step_up(&state, &credential).await;
    let admin = principal_for(&state, &credential).await;

    let target = vec!["user:read".to_owned(), "role:read".to_owned()];
    let preview = set_role_permissions(
        &state,
        &admin,
        &credential,
        "viewer",
        target.clone(),
        1,
        None,
        now(),
    )
    .await;
    let token = preview
        .expect_err("preview")
        .data()
        .and_then(|data| data.get("confirmationToken"))
        .and_then(serde_json::Value::as_str)
        .expect("token")
        .to_owned();

    // Bump the viewer role to revision 2 directly (outside the confirmation).
    let required = [Permission::RolePermissionWrite];
    let auth = WriteAuth {
        session_token: &credential,
        operator_user_id: "admin",
        required: &required,
    };
    set_role_permissions_without_preview(&state, "viewer", vec![Permission::UserRead], 1, &auth)
        .await
        .expect("bump viewer role");

    // Confirming the stale token now returns a revision conflict, not a write.
    let stale_write = set_role_permissions(
        &state,
        &admin,
        &credential,
        "viewer",
        target,
        1,
        Some(&token),
        now(),
    )
    .await;
    assert_code(&stale_write, BusinessCode::RevisionConflict);
}

async fn seed_session(state: &AppState, user_id: &str) -> (String, String) {
    let expiry = now() + state.config.session_ttl;
    let (credential, public_id, csrf) = state
        .store
        .create_session(user_id, Permission::all().to_vec(), expiry)
        .await
        .expect("seed session");
    let _ = public_id;
    (credential, csrf)
}

async fn principal_for(state: &AppState, credential: &str) -> Principal {
    let session = state
        .store
        .session(credential, now())
        .await
        .expect("session query")
        .expect("active session");
    service::resolve_principal(state, &session)
        .await
        .expect("permissions")
}

#[tokio::test]
async fn test_should_revalidate_target_revision_before_issuing_a_confirmation_preview() {
    // B3: the recovery preview must read the target revision in the same
    // critical section that issues the token. Once the target moved on, the
    // preview is a 40902 revision conflict, never a 40901 carrying a stale diff.
    let (state, _clock) = test_state(1000);
    let (credential, _) = seed_session(&state, "admin").await;
    disable_role_permission_step_up(&state, &credential).await;
    let admin = principal_for(&state, &credential).await;
    let required = [Permission::RolePermissionWrite];
    let auth = WriteAuth {
        session_token: &credential,
        operator_user_id: "admin",
        required: &required,
    };

    // Move the viewer role to revision 2 outside the confirmation flow.
    set_role_permissions_without_preview(&state, "viewer", vec![Permission::UserRead], 1, &auth)
        .await
        .expect("bump viewer role");

    let target = vec!["user:read".to_owned(), "role:read".to_owned()];
    let preview = set_role_permissions(
        &state,
        &admin,
        &credential,
        "viewer",
        target.clone(),
        1,
        Some("expired-token"),
        now(),
    )
    .await;
    assert_code(&preview, BusinessCode::RevisionConflict);

    // No confirmation is issued for the stale revision, and the role is intact.
    let role = state
        .store
        .role("viewer")
        .await
        .expect("role")
        .expect("viewer");
    assert_eq!(role.revision, 2);
    assert_eq!(role.permissions, vec![Permission::UserRead]);
}

#[tokio::test]
async fn test_should_refuse_confirmation_preview_after_live_revocation() {
    // B3: a preview must re-read the live authorization in the same transaction.
    // The transport-resolved principal is stale after the admin role is narrowed;
    // the preview must return 403 and leave the target and its revision intact.
    let (state, _clock) = test_state(1000);
    let (credential, _) = seed_session(&state, "admin").await;
    disable_role_permission_step_up(&state, &credential).await;
    let admin = principal_for(&state, &credential).await;
    let required = [Permission::RolePermissionWrite];
    let auth = WriteAuth {
        session_token: &credential,
        operator_user_id: "admin",
        required: &required,
    };

    // Narrow the admin role so the captured principal no longer holds
    // `role:permission:write`.
    set_role_permissions_without_preview(
        &state,
        "admin",
        vec![
            Permission::UserRead,
            Permission::SecurityPolicyManage,
            Permission::AuditRead,
        ],
        1,
        &auth,
    )
    .await
    .expect("narrow admin role");

    let denied = set_role_permissions(
        &state,
        &admin,
        &credential,
        "viewer",
        vec!["role:read".to_owned()],
        1,
        Some("expired-token"),
        now(),
    )
    .await;
    assert_code(&denied, BusinessCode::PermissionDenied);

    let viewer = state
        .store
        .role("viewer")
        .await
        .expect("role")
        .expect("viewer");
    assert_eq!(viewer.revision, 1, "no write may land after revocation");
    assert_eq!(viewer.permissions, vec![Permission::UserRead]);
}

#[tokio::test]
async fn test_should_revalidate_grantable_scope_in_the_review_preview() {
    // B3: review-with-role re-checks the target role and the operator's live
    // grantable scope inside the preview transaction. A reviewer cannot preview
    // granting a role whose permissions they do not hold.
    let config = AppConfig {
        enterprise: Some(EnterpriseProvider::Feishu),
        test_identities: true,
        review_confirmation: true,
        rate_limit: 1000,
        ..AppConfig::default()
    };
    let (state, _clock) = state_with_config(config);
    let (_start, complete) =
        complete_login(&state, v1::LoginPurpose::Apply, "fixture-code", now()).await;
    let proof = complete.application_proof.expect("proof");
    let applied = service::access::apply(&state, &proof, "测试 A", now())
        .await
        .expect("apply");

    let (credential, _) = seed_session(&state, "admin_reviewer").await;
    let reviewer = principal_for(&state, &credential).await;
    let denied = service::access::review(
        &state,
        &reviewer,
        &credential,
        &applied.application_id,
        v1::ReviewDecision::Approve,
        Some("admin"),
        None,
        1,
        Some("expired-token"),
        now(),
    )
    .await;
    assert_code(&denied, BusinessCode::PermissionDenied);

    let application = state
        .store
        .application_by_id(&applied.application_id)
        .await
        .expect("application")
        .expect("record");
    assert_eq!(application.revision, 1);
    assert_eq!(application.status, v1::ApplicationStatus::Pending);
}

async fn enrolled_assignment_admin() -> (AppState, Arc<FixedClock>, Principal, String, String) {
    let (state, clock) = state_with_config(AppConfig {
        enterprise: Some(EnterpriseProvider::Feishu),
        test_identities: true,
        sensitive_confirmation: false,
        ..AppConfig::default()
    });
    let (_, login) = complete_login(
        &state,
        v1::LoginPurpose::Login,
        "admin-code",
        clock.now_utc(),
    )
    .await;
    let challenge = login.challenge.expect("login issued a TOTP challenge");
    let binding = service::auth::begin_totp_binding(&state, &challenge, clock.now_utc())
        .await
        .expect("start admin binding");
    let otp = TotpVerifier::current_code(&binding.secret, clock.now_utc()).expect("login OTP");
    let signed_in = service::auth::verify_totp(&state, &challenge, &otp, clock.now_utc(), "login")
        .await
        .expect("bind and sign in");
    let principal = principal_for(&state, &signed_in.credential).await;
    clock.advance(time::Duration::seconds(30));
    (
        state,
        clock,
        principal,
        signed_in.credential,
        binding.secret,
    )
}

fn assignment_request(role_id: &str) -> v1::AssignRoleRequest {
    v1::AssignRoleRequest {
        user_id: "admin_reviewer".to_owned(),
        role_id: role_id.to_owned(),
        expected_revision: 1,
        confirmation_token: None,
        step_up_token: None,
    }
}

fn verification_request(
    assignment: &v1::AssignRoleRequest,
    code: String,
) -> v1::VerifyStepUpRequest {
    v1::VerifyStepUpRequest {
        code,
        assign_role: Some(v1::RoleAssignmentOperation {
            user_id: assignment.user_id.clone(),
            role_id: assignment.role_id.clone(),
            expected_revision: assignment.expected_revision,
        }),
        set_role_permissions: None,
        integration_config: None,
    }
}

#[tokio::test]
async fn test_should_require_a_fresh_totp_and_consume_one_role_authorization() {
    let (state, clock, admin, credential, secret) = enrolled_assignment_admin().await;
    let mut assignment = assignment_request("reviewer");
    let invalid = verification_request(&assignment, "incorrect".to_owned());
    let result = service::security::verify_step_up(&state, &admin, &credential, &invalid).await;
    assert_code(&result, BusinessCode::InvalidTotpCode);
    let verify = verification_request(
        &assignment,
        TotpVerifier::current_code(&secret, clock.now_utc()).expect("current OTP"),
    );
    let grant = service::security::verify_step_up(&state, &admin, &credential, &verify)
        .await
        .expect("valid OTP issues one operation grant");
    let replay = service::security::verify_step_up(&state, &admin, &credential, &verify).await;
    assert_code(&replay, BusinessCode::InvalidTotpCode);
    assignment.step_up_token = Some(grant.step_up_token);
    let other_role = v1::AssignRoleRequest {
        role_id: "viewer".to_owned(),
        ..assignment.clone()
    };
    let wrong_change =
        service::iam::assign_role(&state, &admin, &credential, &other_role, clock.now_utc()).await;
    assert_code(&wrong_change, BusinessCode::StepUpRequired);
    assert!(
        service::iam::assign_role(&state, &admin, &credential, &assignment, clock.now_utc())
            .await
            .is_ok()
    );
    let repeated =
        service::iam::assign_role(&state, &admin, &credential, &assignment, clock.now_utc()).await;
    assert_code(&repeated, BusinessCode::StepUpRequired);
}

#[tokio::test]
async fn test_should_reject_role_authorization_at_its_expiry() {
    let (state, clock, admin, credential, secret) = enrolled_assignment_admin().await;
    let mut assignment = assignment_request("viewer");
    let verify = verification_request(
        &assignment,
        TotpVerifier::current_code(&secret, clock.now_utc()).expect("current OTP"),
    );
    let grant = service::security::verify_step_up(&state, &admin, &credential, &verify)
        .await
        .expect("operation grant");
    assignment.step_up_token = Some(grant.step_up_token);
    clock.advance(time::Duration::seconds(120));
    let result =
        service::iam::assign_role(&state, &admin, &credential, &assignment, clock.now_utc()).await;
    assert_code(&result, BusinessCode::StepUpRequired);
    let user = state
        .store
        .user("admin_reviewer")
        .await
        .expect("lookup")
        .expect("target exists");
    assert_eq!(user.role_ids, ["reviewer"]);
}

fn permissions_operation(
    request: &v1::SetRolePermissionsRequest,
    code: String,
) -> v1::VerifyStepUpRequest {
    v1::VerifyStepUpRequest {
        code,
        assign_role: None,
        set_role_permissions: Some(v1::RolePermissionsOperation {
            role_id: request.role_id.clone(),
            permissions: request.permissions.clone(),
            expected_revision: request.expected_revision,
            grant_scope: request.grant_scope.clone(),
            rpc_scope: request.rpc_scope.clone(),
        }),
        integration_config: None,
    }
}

#[tokio::test]
async fn test_should_enforce_permission_change_grant_scope_expiry_and_policy_revision() {
    let (state, clock, admin, credential, secret) = enrolled_assignment_admin().await;
    let mut request = v1::SetRolePermissionsRequest {
        role_id: "viewer".to_owned(),
        permissions: vec!["user:read".to_owned(), "role:read".to_owned()],
        expected_revision: 1,
        ..v1::SetRolePermissionsRequest::default()
    };
    let missing =
        service::iam::set_role_permissions(&state, &admin, &credential, &request, state.now())
            .await;
    assert_code(&missing, BusinessCode::StepUpRequired);

    let mut policy = v1::SetStepUpPolicyRequest {
        operation: v1::StepUpOperation::SetRolePermissions.into(),
        required: Some(true),
        ttl_seconds: 45,
        expected_revision: 1,
    };
    let saved = service::security::set_step_up_policy(&state, &admin, &credential, &policy)
        .await
        .expect("save TTL");
    assert_eq!(saved.ttl_seconds, 45);
    let conflict =
        service::security::set_step_up_policy(&state, &admin, &credential, &policy).await;
    assert_code(&conflict, BusinessCode::RevisionConflict);

    let verify = permissions_operation(
        &request,
        TotpVerifier::current_code(&secret, state.now()).expect("OTP"),
    );
    let grant = service::security::verify_step_up(&state, &admin, &credential, &verify)
        .await
        .expect("valid grant");
    assert_eq!(
        grant.expires_at,
        (state.now() + time::Duration::seconds(45))
            .format(&time::format_description::well_known::Rfc3339)
            .expect("RFC3339 timestamp")
    );
    request.step_up_token = Some(grant.step_up_token);
    let mut changed = request.clone();
    changed.permissions = vec!["user:read".to_owned()];
    let mismatch =
        service::iam::set_role_permissions(&state, &admin, &credential, &changed, state.now())
            .await;
    assert_code(&mismatch, BusinessCode::StepUpRequired);
    clock.advance(time::Duration::seconds(45));
    let expired =
        service::iam::set_role_permissions(&state, &admin, &credential, &request, state.now())
            .await;
    assert_code(&expired, BusinessCode::StepUpRequired);

    let verify = permissions_operation(
        &request,
        TotpVerifier::current_code(&secret, state.now()).expect("OTP"),
    );
    let grant = service::security::verify_step_up(&state, &admin, &credential, &verify)
        .await
        .expect("new grant");
    policy.expected_revision = saved.revision;
    policy.ttl_seconds = 60;
    service::security::set_step_up_policy(&state, &admin, &credential, &policy)
        .await
        .expect("change policy");
    request.step_up_token = Some(grant.step_up_token);
    let invalidated =
        service::iam::set_role_permissions(&state, &admin, &credential, &request, state.now())
            .await;
    assert_code(&invalidated, BusinessCode::StepUpRequired);
    let unchanged = state
        .store
        .role("viewer")
        .await
        .expect("read role")
        .expect("viewer");
    assert_eq!(unchanged.revision, 1);
    assert_eq!(unchanged.permissions, [Permission::UserRead]);

    clock.advance(time::Duration::seconds(30));
    let verify = permissions_operation(
        &request,
        TotpVerifier::current_code(&secret, state.now()).expect("OTP"),
    );
    let grant = service::security::verify_step_up(&state, &admin, &credential, &verify)
        .await
        .expect("current grant");
    request.step_up_token = Some(grant.step_up_token);
    let updated =
        service::iam::set_role_permissions(&state, &admin, &credential, &request, state.now())
            .await
            .expect("commit exact set");
    assert_eq!(updated.permissions, request.permissions);
    assert_eq!(updated.revision, 2);
}

#[tokio::test]
async fn test_should_require_policy_privilege_even_when_role_verification_is_disabled() {
    let (state, _, admin, credential, _) = enrolled_assignment_admin().await;
    disable_role_permission_step_up(&state, &credential).await;
    let allow_role_edits = v1::SetRolePermissionsRequest {
        role_id: "reviewer".to_owned(),
        permissions: vec!["role:permission:write".to_owned()],
        expected_revision: 1,
        ..v1::SetRolePermissionsRequest::default()
    };
    service::iam::set_role_permissions(&state, &admin, &credential, &allow_role_edits, state.now())
        .await
        .expect("set up delegated role editor");
    let (editor_session, _) = seed_session(&state, "admin_reviewer").await;
    let editor = principal_for(&state, &editor_session).await;

    let read = service::security::list_step_up_policies(&state, &editor, &editor_session).await;
    assert_code(&read, BusinessCode::PermissionDenied);
    let edit = service::security::set_step_up_policy(
        &state,
        &editor,
        &editor_session,
        &v1::SetStepUpPolicyRequest {
            operation: v1::StepUpOperation::AssignRole.into(),
            required: Some(false),
            ttl_seconds: 120,
            expected_revision: 1,
        },
    )
    .await;
    assert_code(&edit, BusinessCode::PermissionDenied);
    let mut elevation = allow_role_edits;
    elevation.expected_revision = 2;
    elevation
        .permissions
        .push("security:policy:manage".to_owned());
    let elevation = service::iam::set_role_permissions(
        &state,
        &editor,
        &editor_session,
        &elevation,
        state.now(),
    )
    .await;
    assert_code(&elevation, BusinessCode::PermissionDenied);

    let assignment = assignment_request("viewer");
    let denied =
        service::iam::assign_role(&state, &editor, &editor_session, &assignment, state.now()).await;
    assert_code(&denied, BusinessCode::PermissionDenied);
}

#[tokio::test]
async fn test_should_bind_permission_change_to_target_and_session_and_recheck_live_privilege() {
    let (state, clock, admin, credential, secret) = enrolled_assignment_admin().await;
    let mut request = v1::SetRolePermissionsRequest {
        role_id: "viewer".to_owned(),
        permissions: vec!["user:read".to_owned(), "role:read".to_owned()],
        expected_revision: 1,
        ..v1::SetRolePermissionsRequest::default()
    };
    let verify = permissions_operation(&request, "00000".to_owned());
    let invalid = service::security::verify_step_up(&state, &admin, &credential, &verify).await;
    assert_code(&invalid, BusinessCode::InvalidTotpCode);
    let code = TotpVerifier::current_code(&secret, state.now()).expect("OTP");
    let verify = permissions_operation(&request, code);
    let grant = service::security::verify_step_up(&state, &admin, &credential, &verify)
        .await
        .expect("verify viewer permission change");
    request.step_up_token = Some(grant.step_up_token);
    let repeated_otp =
        service::security::verify_step_up(&state, &admin, &credential, &verify).await;
    assert_code(&repeated_otp, BusinessCode::InvalidTotpCode);

    let (other_session, _) = seed_session(&state, "admin").await;
    let mismatched_session =
        service::iam::set_role_permissions(&state, &admin, &other_session, &request, state.now())
            .await;
    assert_code(&mismatched_session, BusinessCode::StepUpRequired);

    let different_role = v1::SetRolePermissionsRequest {
        role_id: "reviewer".to_owned(),
        ..request.clone()
    };
    let mismatched_role = service::iam::set_role_permissions(
        &state,
        &admin,
        &credential,
        &different_role,
        state.now(),
    )
    .await;
    assert_code(&mismatched_role, BusinessCode::StepUpRequired);

    let mut revoke = v1::SetRolePermissionsRequest {
        role_id: "admin".to_owned(),
        permissions: vec!["security:policy:manage".to_owned(), "audit:read".to_owned()],
        expected_revision: 1,
        ..v1::SetRolePermissionsRequest::default()
    };
    let remove_last_manager = v1::SetRolePermissionsRequest {
        permissions: vec![],
        ..revoke.clone()
    };
    let denied = service::iam::set_role_permissions(
        &state,
        &admin,
        &credential,
        &remove_last_manager,
        state.now(),
    )
    .await;
    assert_code(&denied, BusinessCode::PermissionDenied);
    clock.advance(time::Duration::seconds(30));
    let verify = permissions_operation(
        &revoke,
        TotpVerifier::current_code(&secret, state.now()).expect("next OTP"),
    );
    let grant = service::security::verify_step_up(&state, &admin, &credential, &verify)
        .await
        .expect("verify removal of role-write privilege");
    revoke.step_up_token = Some(grant.step_up_token);
    let updated =
        service::iam::set_role_permissions(&state, &admin, &credential, &revoke, state.now())
            .await
            .expect("drop role-write privilege");
    assert!(
        updated
            .permissions
            .iter()
            .any(|permission| permission == "rate-limit:manage")
    );

    let revoked =
        service::iam::set_role_permissions(&state, &admin, &credential, &request, state.now())
            .await;
    assert_code(&revoked, BusinessCode::PermissionDenied);
    let viewer = state
        .store
        .role("viewer")
        .await
        .expect("read")
        .expect("viewer");
    assert_eq!(viewer.revision, 1);
    assert_eq!(viewer.permissions, [Permission::UserRead]);
    let reviewer = state
        .store
        .role("reviewer")
        .await
        .expect("read")
        .expect("reviewer");
    assert_eq!(reviewer.revision, 1);
}

#[tokio::test]
async fn test_should_reject_totp_verification_for_a_different_role_delegation_scope() {
    let (state, _, admin, credential, secret) = enrolled_assignment_admin().await;
    let mut request = v1::SetRolePermissionsRequest {
        role_id: "reviewer".to_owned(),
        permissions: vec!["user:read".to_owned(), "user:role:assign".to_owned()],
        expected_revision: 1,
        grant_scope: Some(v1::RoleGrantScope {
            role_ids: vec!["viewer".to_owned()],
            inherited: false,
        }),
        ..v1::SetRolePermissionsRequest::default()
    };
    let verify = permissions_operation(
        &request,
        TotpVerifier::current_code(&secret, state.now()).expect("OTP"),
    );
    let grant = service::security::verify_step_up(&state, &admin, &credential, &verify)
        .await
        .expect("verify exact delegation scope");
    request.step_up_token = Some(grant.step_up_token);
    let mut changed = request.clone();
    changed.grant_scope = Some(v1::RoleGrantScope {
        role_ids: vec![],
        inherited: true,
    });
    let mismatch =
        service::iam::set_role_permissions(&state, &admin, &credential, &changed, state.now())
            .await;
    assert_code(&mismatch, BusinessCode::StepUpRequired);
    let result =
        service::iam::set_role_permissions(&state, &admin, &credential, &request, state.now())
            .await
            .expect("apply confirmed delegation scope");
    assert_eq!(result.grant_scope, request.grant_scope);
}

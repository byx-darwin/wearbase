//! Protobuf (PB) transport for the v0.1 backend.
//!
//! The product ships the HTTP/JSON transport for the browser, but the approved
//! contract also requires a PB wire path so success, failure, request-id
//! metadata, and protected session metadata can be replayed and verified
//! against the HTTP/JSON mapping. This module is that runtime path: it decodes a
//! serialized `wearbase.admin.v1` request message, runs the *same* guard and
//! service pipeline the HTTP handlers use (interface rate limit, session
//! credential, same-origin + CSRF on writes, then the transport-independent
//! service layer), and returns either the serialized response message or a
//! `google.rpc.Status` whose `details` carries the typed `BusinessError` — plus
//! the equivalent request-id and session-credential metadata the browser gets
//! as `X-Request-Id` and the `HttpOnly` cookie.
//!
//! The session credential, CSRF token, login nonce, and origin travel in
//! [`PbMetadata`]; they are the PB equivalents of the HTTP cookie and headers
//! and must be protected in the same way (never exposed to scripts).

use prost::Message;
use wearbase_server_support::protobuf;

use crate::{
    domain::{ApiError, BusinessCode, FieldError, quota::Endpoint},
    pb,
    proto::admin::v1,
    service::{self, AppState},
};

/// The PB metadata carrying protected transport state: the session credential,
/// CSRF token, browser login nonce, and origin. The request id is intentionally
/// absent: it is a server-generated tracing identifier supplied by the
/// transport, never accepted from client metadata.
#[derive(Debug, Clone, Default)]
pub struct PbMetadata {
    /// The opaque session credential (HTTP `wb_session` cookie equivalent).
    pub session_token: Option<String>,
    /// The CSRF token bound to the session (HTTP `X-CSRF-Token` equivalent).
    pub csrf_token: Option<String>,
    /// The browser nonce the login state was issued to (HTTP `wb_login_nonce`).
    pub browser_nonce: Option<String>,
    /// The request origin (HTTP `Origin` header equivalent).
    pub origin: Option<String>,
    /// Browser Fetch Metadata used to refuse explicit cross-origin cookie requests.
    pub fetch_site: Option<String>,
}

/// A successful PB dispatch.
#[derive(Debug)]
pub struct PbOk {
    /// The serialized response message (ProtoJSON-equivalent fields).
    pub message: Vec<u8>,
    /// A newly issued session credential, returned by `VerifyTotp`.
    pub session_token: Option<String>,
    /// A newly issued CSRF token, returned by `VerifyTotp`.
    pub csrf_token: Option<String>,
    /// A newly issued browser nonce, returned by `StartLogin`.
    pub browser_nonce: Option<String>,
    /// Whether the transport must delete the session and CSRF cookies because
    /// the server confirmed the session revocation (`Logout`).
    pub clear_session: bool,
    /// The server-side request id for this call.
    pub request_id: String,
}

/// A failed PB dispatch: a `google.rpc.Status` whose details carry the typed
/// `BusinessError`, plus the request id metadata and the equivalent HTTP status.
#[derive(Debug)]
pub struct PbError {
    /// The status with a typed `wearbase.admin.v1.BusinessError` detail.
    pub status: crate::proto::google::rpc::Status,
    /// The server-side request id for this call.
    pub request_id: String,
    /// The HTTP status the JSON transport returns for the same business code.
    pub http_status: http::StatusCode,
    /// The retry window carried by the same rate-limit decision as the typed
    /// detail; `None` means both the header and the detail omit it.
    pub retry_after_seconds: Option<u64>,
}

/// The outcome of one PB dispatch.
#[derive(Debug)]
pub enum PbOutcome {
    /// The call succeeded.
    Ok(PbOk),
    /// The call failed with a machine-readable status.
    Err(PbError),
}

impl PbOutcome {
    /// Builds a success outcome from an encodable response message.
    fn ok<M: Message>(message: &M, request_id: String) -> Self {
        Self::Ok(PbOk {
            message: message.encode_to_vec(),
            session_token: None,
            csrf_token: None,
            browser_nonce: None,
            clear_session: false,
            request_id,
        })
    }

    /// Builds a failure outcome from an [`ApiError`].
    fn err(error: &ApiError, request_id: String) -> Self {
        Self::Err(PbError {
            status: pb::status_for(error),
            request_id,
            http_status: error.code().http_status(),
            retry_after_seconds: error.retry_after_seconds(),
        })
    }
}

/// Dispatches one PB request through the shared guard and service pipeline.
///
/// `method` is the full RPC name (e.g. `AuthService/VerifyTotp`); `body` is the serialized
/// request message; `metadata` carries the protected transport state; and
/// `request_id` is the server-generated tracing identifier the transport
/// assigned to this call (mirroring the HTTP `X-Request-Id` header). The
/// request id is never read from client metadata.
///
/// # Errors
///
/// Errors are returned as [`PbOutcome::Err`], never as a `Result`, so a client
/// always receives a machine-readable `google.rpc.Status` on failure.
pub async fn dispatch(
    state: &AppState,
    method: &str,
    body: &[u8],
    metadata: &PbMetadata,
    now: time::OffsetDateTime,
    request_id: &str,
) -> PbOutcome {
    let Some(endpoint) = Endpoint::parse(method) else {
        return PbOutcome::err(
            &ApiError::new(BusinessCode::NotFound),
            request_id.to_owned(),
        );
    };
    let result = if let Some(operation) = crate::domain::audit::SensitiveOperation::from_rpc(method)
    {
        dispatch_audited(state, body, metadata, now, request_id, operation, endpoint).await
    } else {
        dispatch_inner(
            state,
            method,
            body,
            metadata,
            now,
            request_id.to_owned(),
            endpoint,
        )
        .await
    };
    match result {
        Ok(message) => message,
        Err(error) => PbOutcome::err(&error, request_id.to_owned()),
    }
}

async fn dispatch_audited(
    state: &AppState,
    body: &[u8],
    metadata: &PbMetadata,
    now: time::OffsetDateTime,
    request_id: &str,
    operation: crate::domain::audit::SensitiveOperation,
    endpoint: Endpoint,
) -> Result<PbOutcome, ApiError> {
    use crate::domain::audit::SensitiveOperation;
    let metadata = service::audit::MutationMetadata {
        endpoint,
        request_id,
        session_token: metadata.session_token.as_deref(),
        csrf_token: metadata.csrf_token.as_deref(),
        origin: metadata.origin.as_deref(),
        fetch_site: metadata.fetch_site.as_deref(),
        now,
    };
    let request_id = request_id.to_owned();
    macro_rules! apply_audited {
        ($apply:path) => {{
            let response =
                service::audit::execute(state, metadata, operation, || decode(body), $apply)
                    .await?;
            PbOutcome::ok(&response, request_id)
        }};
    }
    let outcome = match operation {
        SensitiveOperation::AssignRole => apply_audited!(service::iam::assign_role_with_audit),
        SensitiveOperation::ReviewIncident => apply_audited!(service::ops_admin::review),
        SensitiveOperation::UpdateUser => apply_audited!(service::user_directory::update),
        SensitiveOperation::SaveDepartment => apply_audited!(service::departments::save),
        SensitiveOperation::SaveMenuRule => apply_audited!(service::menu_rules::save),
        SensitiveOperation::SetRolePermissions => {
            apply_audited!(service::iam::set_role_permissions_with_audit)
        }
        SensitiveOperation::SetStepUpPolicy => apply_audited!(service::audit::write_step_up_policy),
        SensitiveOperation::SetStorageConfig => {
            apply_audited!(service::integration::set_storage_config)
        }
        SensitiveOperation::SaveStorageTopology => {
            apply_audited!(service::integration::topology::save)
        }
        SensitiveOperation::ConfirmTotpReplacement => {
            apply_audited!(service::auth::replacement::confirm)
        }
        SensitiveOperation::ConfirmProfileEmail => apply_audited!(service::profile_email::confirm),
        SensitiveOperation::SaveSmsScene => apply_audited!(service::integration::sms_scene::save),
        SensitiveOperation::SetNotificationConfig => {
            apply_audited!(service::integration::set_notification_config)
        }
    };
    Ok(outcome)
}

/// Resolves the session credential from protected metadata.
async fn resolve_session(
    state: &AppState,
    metadata: &PbMetadata,
    now: time::OffsetDateTime,
) -> Result<crate::store::SessionRecord, ApiError> {
    service::guards::resolve_session(state, metadata.session_token.as_deref(), now).await
}

/// Verifies the same-origin and CSRF binding for a write.
fn check_write_binding(
    state: &AppState,
    metadata: &PbMetadata,
    session: &crate::store::SessionRecord,
) -> Result<(), ApiError> {
    service::guards::check_write_binding(
        state,
        metadata.origin.as_deref(),
        metadata.csrf_token.as_deref(),
        session,
    )
}

/// Resolves the principal for an authenticated session.
async fn principal_for(
    state: &AppState,
    session: &crate::store::SessionRecord,
) -> Result<service::Principal, ApiError> {
    service::resolve_principal(state, session).await
}

/// Decodes a request message of type `M`, mapping failures to `invalid_field`.
fn decode<M: Message + Default>(body: &[u8]) -> Result<M, ApiError> {
    protobuf::decode_body(body).map_err(|_| {
        ApiError::invalid_field(vec![FieldError {
            field: "body",
            reason: "invalid_pb",
        }])
    })
}

/// The per-method dispatch, mirroring the HTTP handlers' guard order.
#[allow(
    clippy::too_many_lines,
    reason = "the dispatcher mirrors every RPC the HTTP transport exposes"
)]
async fn dispatch_inner(
    state: &AppState,
    method: &str,
    body: &[u8],
    metadata: &PbMetadata,
    now: time::OffsetDateTime,
    request_id: String,
    endpoint: Endpoint,
) -> Result<PbOutcome, ApiError> {
    service::guards::check_rate_limit(
        state,
        endpoint,
        metadata.session_token.as_deref(),
        metadata.fetch_site.as_deref(),
        now,
    )
    .await?;

    match method {
        "ProfileService/GetEmail" => {
            let session = resolve_session(state, metadata, now).await?;
            let _: v1::GetProfileEmailRequest = decode(body)?;
            let view = service::profile_email::get(state, &session).await?;
            Ok(PbOutcome::ok(&view, request_id))
        }
        "ProfileService/SendEmailCode" => {
            let session = resolve_session(state, metadata, now).await?;
            check_write_binding(state, metadata, &session)?;
            let input = decode(body)?;
            let view = service::profile_email::send(state, &session, &input, now).await?;
            Ok(PbOutcome::ok(&view, request_id))
        }
        _ if crate::domain::quota::is_totp_replacement(method) => {
            dispatch_totp_replacement(state, method, body, metadata, now, request_id).await
        }
        // ── AuthService ──────────────────────────────────────────────────
        "AuthService/StartLogin" => {
            let request: v1::StartLoginRequest = decode(body)?;
            let purpose = v1::LoginPurpose::try_from(request.purpose).unwrap_or_default();
            let outcome = service::auth::start_login(state, purpose, now).await?;
            let mut ok = PbOutcome::ok(&outcome.view, request_id);
            if let PbOutcome::Ok(ok) = &mut ok {
                ok.browser_nonce = Some(outcome.browser_nonce);
            }
            Ok(ok)
        }
        "AuthService/CompleteEnterpriseLogin" => {
            let request: v1::CompleteEnterpriseLoginRequest = decode(body)?;
            let browser_nonce = metadata.browser_nonce.as_deref().unwrap_or_default();
            let response = service::auth::complete_enterprise_login(
                state,
                &request.state,
                browser_nonce,
                &request.code,
                now,
            )
            .await?;
            Ok(PbOutcome::ok(&response, request_id))
        }
        "AuthService/BeginTotpBinding" => {
            let request: v1::BeginTotpBindingRequest = decode(body)?;
            let response =
                service::auth::begin_totp_binding(state, &request.challenge, now).await?;
            Ok(PbOutcome::ok(&response, request_id))
        }
        "AuthService/VerifyTotp" => {
            let request: v1::VerifyTotpRequest = decode(body)?;
            let issued = service::auth::verify_totp(
                state,
                &request.challenge,
                &request.code,
                now,
                &request_id,
            )
            .await?;
            Ok(PbOutcome::Ok(PbOk {
                message: issued.view.encode_to_vec(),
                session_token: Some(issued.credential),
                csrf_token: Some(issued.csrf_token),
                browser_nonce: None,
                clear_session: false,
                request_id,
            }))
        }
        "AuthService/Logout" => {
            let session = resolve_session(state, metadata, now).await?;
            check_write_binding(state, metadata, &session)?;
            service::auth::logout(state, &session.token).await?;
            let mut ok = PbOutcome::ok(&v1::LogoutResponse {}, request_id);
            if let PbOutcome::Ok(ok) = &mut ok {
                // Delete the client cookies only after the server confirmed the
                // revocation; a failed logout keeps the credential so the
                // client can retry rather than silently discarding a live one.
                ok.clear_session = true;
            }
            Ok(ok)
        }
        "AuthService/GetSession" => {
            let session = resolve_session(state, metadata, now).await?;
            let view = service::auth::session_view_for(state, &session).await?;
            Ok(PbOutcome::ok(&view, request_id))
        }

        // ── AccessService ────────────────────────────────────────────────
        "AccessService/Apply" => {
            let request: v1::ApplyRequest = decode(body)?;
            let response = service::access::apply_in_department(
                state,
                &request.application_proof,
                &request.display_name,
                request.department_id.as_deref(),
                now,
            )
            .await?;
            Ok(PbOutcome::ok(&response, request_id))
        }
        "AccessService/GetApplication" => {
            let request: v1::GetApplicationRequest = decode(body)?;
            let session = match resolve_session(state, metadata, now).await {
                Ok(session) => Some(session),
                Err(error)
                    if matches!(
                        error.code(),
                        BusinessCode::Unauthenticated | BusinessCode::SessionExpired
                    ) =>
                {
                    None
                }
                Err(error) => return Err(error),
            };
            let principal = match session.as_ref() {
                Some(session) => Some(principal_for(state, session).await?),
                None => None,
            };
            let application_id = empty_to_none(&request.application_id);
            let proof = empty_to_none(&request.application_proof);
            let response = service::access::get_application(
                state,
                application_id,
                proof,
                principal.as_ref(),
                now,
            )
            .await?;
            Ok(PbOutcome::ok(&response, request_id))
        }
        "AccessService/ListDepartments" => {
            let request: v1::ListDepartmentsRequest = decode(body)?;
            let principal = if request.application_proof.is_some() {
                None
            } else {
                let session = resolve_session(state, metadata, now).await?;
                Some(principal_for(state, &session).await?)
            };
            let response =
                service::departments::list(state, principal.as_ref(), &request, now).await?;
            Ok(PbOutcome::ok(&response, request_id))
        }
        "AccessService/ListApplications" => {
            let request: v1::ListAccessApplicationsRequest = decode(body)?;
            let session = resolve_session(state, metadata, now).await?;
            let principal = principal_for(state, &session).await?;
            let response = service::access::list_applications(state, &principal, &request).await?;
            Ok(PbOutcome::ok(&response, request_id))
        }
        "AccessService/Review" => {
            let request: v1::ReviewRequest = decode(body)?;
            let session = resolve_session(state, metadata, now).await?;
            check_write_binding(state, metadata, &session)?;
            let principal = principal_for(state, &session).await?;
            let role_id = request.role_id.as_deref().filter(|role| !role.is_empty());
            let note = request.note.as_deref().filter(|note| !note.is_empty());
            let confirmation_token = request
                .confirmation_token
                .as_deref()
                .filter(|token| !token.is_empty());
            let decision = v1::ReviewDecision::try_from(request.decision).unwrap_or_default();
            let response = service::access::review(
                state,
                &principal,
                &session.token,
                &request.application_id,
                decision,
                role_id,
                note,
                request.expected_revision,
                confirmation_token,
                now,
            )
            .await?;
            Ok(PbOutcome::ok(&response, request_id))
        }

        // ── IamService ───────────────────────────────────────────────────
        "IamService/ListUsers" => {
            let request: v1::ListUsersRequest = decode(body)?;
            let session = resolve_session(state, metadata, now).await?;
            let principal = principal_for(state, &session).await?;
            let response =
                service::iam::list_users(state, &principal, request.page_size, &request.page_token)
                    .await?;
            Ok(PbOutcome::ok(&response, request_id))
        }
        "IamService/ListRoles" => {
            let request: v1::ListRolesRequest = decode(body)?;
            let session = resolve_session(state, metadata, now).await?;
            let principal = principal_for(state, &session).await?;
            let response =
                service::iam::list_roles(state, &principal, request.page_size, &request.page_token)
                    .await?;
            Ok(PbOutcome::ok(&response, request_id))
        }
        "IamService/ListPermissions" => {
            let request: v1::ListPermissionsRequest = decode(body)?;
            let session = resolve_session(state, metadata, now).await?;
            let principal = principal_for(state, &session).await?;
            let response =
                service::iam::list_permissions(&principal, request.page_size, &request.page_token)?;
            Ok(PbOutcome::ok(&response, request_id))
        }
        "IamService/ListApiResources" => {
            let session = resolve_session(state, metadata, now).await?;
            let principal = principal_for(state, &session).await?;
            let _: v1::ListApiResourcesRequest = decode(body)?;
            let response = service::iam::list_api_resources(&principal)?;
            Ok(PbOutcome::ok(&response, request_id))
        }
        "IamService/ListMenuRules" => {
            let _: v1::ListMenuRulesRequest = decode(body)?;
            let session = resolve_session(state, metadata, now).await?;
            principal_for(state, &session).await?;
            let response = service::menu_rules::list(state).await?;
            Ok(PbOutcome::ok(&response, request_id))
        }
        "RateLimitService/ListRules" => {
            let session = resolve_session(state, metadata, now).await?;
            let principal = principal_for(state, &session).await?;
            let _: v1::ListRateLimitRulesRequest = decode(body)?;
            let response = service::quota::list_rules(state, &principal, &session.token).await?;
            Ok(PbOutcome::ok(&response, request_id))
        }
        "RateLimitService/GetRule" => {
            let session = resolve_session(state, metadata, now).await?;
            let principal = principal_for(state, &session).await?;
            let request: v1::GetRateLimitRuleRequest = decode(body)?;
            let response =
                service::quota::get_rule(state, &principal, &session.token, &request).await?;
            Ok(PbOutcome::ok(&response, request_id))
        }
        "RateLimitService/SetDefaultRule" => {
            let session = resolve_session(state, metadata, now).await?;
            check_write_binding(state, metadata, &session)?;
            let principal = principal_for(state, &session).await?;
            let request: v1::SetDefaultRateLimitRuleRequest = decode(body)?;
            let response =
                service::quota::set_default_rule(state, &principal, &session.token, &request)
                    .await?;
            Ok(PbOutcome::ok(&response, request_id))
        }
        "RateLimitService/SetRule" => {
            let session = resolve_session(state, metadata, now).await?;
            check_write_binding(state, metadata, &session)?;
            let principal = principal_for(state, &session).await?;
            let request: v1::SetRateLimitRuleRequest = decode(body)?;
            let response =
                service::quota::set_rule(state, &principal, &session.token, &request).await?;
            Ok(PbOutcome::ok(&response, request_id))
        }
        "AuditService/ListIncidents" => {
            let session = resolve_session(state, metadata, now).await?;
            let principal = principal_for(state, &session).await?;
            let response =
                service::ops_admin::list(state, &principal, &session.token, &decode(body)?).await?;
            Ok(PbOutcome::ok(&response, request_id))
        }
        "AuditService/GetIncident" => {
            let session = resolve_session(state, metadata, now).await?;
            let principal = principal_for(state, &session).await?;
            let response =
                service::ops_admin::get(state, &principal, &session.token, &decode(body)?).await?;
            Ok(PbOutcome::ok(&response, request_id))
        }
        "AuditService/ListEvents" => {
            let session = resolve_session(state, metadata, now).await?;
            let principal = principal_for(state, &session).await?;
            let request: v1::ListEventsRequest = decode(body)?;
            let response =
                service::audit::list_events(state, &principal, &session.token, &request).await?;
            Ok(PbOutcome::ok(&response, request_id))
        }
        "SecurityService/ListStepUpPolicies" => {
            let _: v1::ListStepUpPoliciesRequest = decode(body)?;
            let session = resolve_session(state, metadata, now).await?;
            let principal = principal_for(state, &session).await?;
            let response =
                service::security::list_step_up_policies(state, &principal, &session.token).await?;
            Ok(PbOutcome::ok(&response, request_id))
        }
        "SecurityService/VerifyStepUp" => {
            let request: v1::VerifyStepUpRequest = decode(body)?;
            let session = resolve_session(state, metadata, now).await?;
            check_write_binding(state, metadata, &session)?;
            let principal = principal_for(state, &session).await?;
            let response =
                service::security::verify_step_up(state, &principal, &session.token, &request)
                    .await?;
            Ok(PbOutcome::ok(&response, request_id))
        }

        _ => dispatch_integration(state, method, body, metadata, now, request_id).await,
    }
}

async fn dispatch_totp_replacement(
    state: &AppState,
    method: &str,
    body: &[u8],
    metadata: &PbMetadata,
    now: time::OffsetDateTime,
    request_id: String,
) -> Result<PbOutcome, ApiError> {
    use service::auth::replacement;

    let session = resolve_session(state, metadata, now).await?;
    check_write_binding(state, metadata, &session)?;
    match method {
        "AuthService/StartTotpReplacement" => {
            let _: v1::StartTotpReplacementRequest = decode(body)?;
            let start = replacement::start(state, &session, now).await?;
            let mut response = PbOutcome::ok(&start.view, request_id);
            if let PbOutcome::Ok(ok) = &mut response {
                ok.browser_nonce = Some(start.browser_nonce);
            }
            Ok(response)
        }
        "AuthService/VerifyTotpReplacementIdentity" => {
            let input = decode(body)?;
            let nonce = metadata.browser_nonce.as_deref().unwrap_or_default();
            let view = replacement::verify_identity(state, &session, nonce, &input, now).await?;
            Ok(PbOutcome::ok(&view, request_id))
        }
        "AuthService/BeginTotpReplacement" => {
            let input = decode(body)?;
            let view = replacement::begin(state, &session, &input, now).await?;
            Ok(PbOutcome::ok(&view, request_id))
        }
        _ => Err(ApiError::new(BusinessCode::NotFound)),
    }
}

async fn dispatch_integration(
    state: &AppState,
    method: &str,
    body: &[u8],
    metadata: &PbMetadata,
    now: time::OffsetDateTime,
    request_id: String,
) -> Result<PbOutcome, ApiError> {
    let session = resolve_session(state, metadata, now).await?;
    let principal = principal_for(state, &session).await?;
    macro_rules! invoke {
        ($operation:ident, $input:ident, $write:literal $(, $family:ident)?) => {{
            if $write {
                check_write_binding(state, metadata, &session)?;
            }
            let input: v1::$input = decode(body)?;
            let response = service::integration::$operation(state, &principal, &session.token, &input
                $(, crate::domain::integration::IntegrationFamily::$family)?).await?;
            Ok(PbOutcome::ok(&response, request_id))
        }};
    }
    service::integration::dispatch_integration!(method, invoke)
}

/// Converts an empty string to `None` for optional request fields.
fn empty_to_none(value: &str) -> Option<&str> {
    if value.is_empty() { None } else { Some(value) }
}

#[cfg(test)]
mod tests {
    // Test code may surface assertion failures directly.
    #![allow(
        clippy::expect_used,
        clippy::panic,
        clippy::unwrap_used,
        reason = "test assertions"
    )]

    use prost::Message;

    use super::*;
    use crate::proto::admin::v1::BusinessError;

    fn detail(outcome: &PbOutcome) -> BusinessError {
        let PbOutcome::Err(error) = outcome else {
            panic!("expected an error outcome");
        };
        BusinessError::decode(
            error
                .status
                .details
                .first()
                .expect("detail")
                .value
                .as_slice(),
        )
        .expect("decode detail")
    }

    #[test]
    fn test_should_carry_the_same_retry_window_in_detail_and_transport_metadata() {
        let outcome = PbOutcome::err(&ApiError::rate_limited(Some(60)), "req-1".to_owned());
        let PbOutcome::Err(error) = &outcome else {
            panic!("expected an error outcome");
        };
        assert_eq!(error.retry_after_seconds, Some(60));
        assert_eq!(
            detail(&outcome)
                .rate_limit
                .expect("detail")
                .retry_after_seconds,
            Some(60)
        );
    }

    #[test]
    fn test_should_omit_the_retry_window_from_detail_and_transport_metadata() {
        let outcome = PbOutcome::err(&ApiError::rate_limited(None), "req-1".to_owned());
        let PbOutcome::Err(error) = &outcome else {
            panic!("expected an error outcome");
        };
        assert_eq!(error.retry_after_seconds, None);
        assert!(detail(&outcome).rate_limit.is_none());
    }
}

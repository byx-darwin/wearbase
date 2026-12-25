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
    domain::{ApiError, BusinessCode, FieldError},
    modules::quota::domain::Endpoint,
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
    let result = if let Some(operation) =
        crate::modules::audit::domain::SensitiveOperation::from_rpc(method)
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
    operation: crate::modules::audit::domain::SensitiveOperation,
    endpoint: Endpoint,
) -> Result<PbOutcome, ApiError> {
    use crate::modules::audit::domain::SensitiveOperation;
    let metadata = crate::modules::audit::service::MutationMetadata {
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
            let response = crate::modules::audit::service::execute(
                state,
                metadata,
                operation,
                || decode(body),
                $apply,
            )
            .await?;
            PbOutcome::ok(&response, request_id)
        }};
    }
    let outcome = match operation {
        SensitiveOperation::AssignRole => {
            apply_audited!(crate::modules::iam::service::assign_role_with_audit)
        }
        SensitiveOperation::ReviewApplication => {
            apply_audited!(crate::modules::identity::access::review_with_audit)
        }
        SensitiveOperation::SaveAlertRule => {
            apply_audited!(crate::modules::observability::alerts::save_alert_rule)
        }
        SensitiveOperation::SetAlertRuleEnabled => {
            apply_audited!(crate::modules::observability::alerts::set_alert_rule_enabled)
        }
        SensitiveOperation::ListLogs => apply_audited!(crate::modules::observability::list_logs),
        SensitiveOperation::GetTrace => apply_audited!(crate::modules::observability::get_trace),
        SensitiveOperation::ListTraces => {
            apply_audited!(crate::modules::observability::list_traces)
        }
        SensitiveOperation::ListSlowOperations => {
            apply_audited!(crate::modules::observability::list_slow_operations)
        }
        SensitiveOperation::ReviewIncident => {
            apply_audited!(crate::modules::incident::service::review)
        }
        SensitiveOperation::UpdateUser => {
            apply_audited!(crate::modules::iam::user_directory::update)
        }
        SensitiveOperation::SaveDepartment => {
            apply_audited!(crate::modules::organization::service::save)
        }
        SensitiveOperation::SaveMenuRule => apply_audited!(crate::modules::iam::menu_rules::save),
        SensitiveOperation::SetRolePermissions => {
            apply_audited!(crate::modules::iam::service::set_role_permissions_with_audit)
        }
        SensitiveOperation::SetStepUpPolicy => {
            apply_audited!(crate::modules::audit::service::write_step_up_policy)
        }
        SensitiveOperation::SetStorageConfig => {
            apply_audited!(crate::modules::storage::service::set_storage_config)
        }
        SensitiveOperation::SaveStorageTopology => {
            apply_audited!(crate::modules::storage::topology::save)
        }
        SensitiveOperation::ConfirmTotpReplacement => {
            apply_audited!(crate::modules::identity::service::replacement::confirm)
        }
        SensitiveOperation::ConfirmProfileEmail => {
            apply_audited!(crate::modules::identity::profile_email::confirm)
        }
        SensitiveOperation::SaveSmsScene => {
            apply_audited!(crate::modules::notification::service::sms_scene::save)
        }
        SensitiveOperation::SetNotificationConfig => {
            apply_audited!(crate::modules::notification::service::set_notification_config)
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
    crate::shared::guards::resolve_session(state, metadata.session_token.as_deref(), now).await
}

/// Verifies the same-origin and CSRF binding for a write.
fn check_write_binding(
    state: &AppState,
    metadata: &PbMetadata,
    session: &crate::store::SessionRecord,
) -> Result<(), ApiError> {
    crate::shared::guards::check_write_binding(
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
    crate::shared::guards::check_rate_limit(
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
            let view = crate::modules::identity::profile_email::get(state, &session).await?;
            Ok(PbOutcome::ok(&view, request_id))
        }
        "ProfileService/SendEmailCode" => {
            let session = resolve_session(state, metadata, now).await?;
            check_write_binding(state, metadata, &session)?;
            let input = decode(body)?;
            let view =
                crate::modules::identity::profile_email::send(state, &session, &input, now).await?;
            Ok(PbOutcome::ok(&view, request_id))
        }
        _ if crate::modules::quota::domain::is_totp_replacement(method) => {
            dispatch_totp_replacement(state, method, body, metadata, now, request_id).await
        }
        // ── AuthService ──────────────────────────────────────────────────
        "AuthService/StartLogin" => {
            let request: v1::StartLoginRequest = decode(body)?;
            let purpose = v1::LoginPurpose::try_from(request.purpose).unwrap_or_default();
            let outcome =
                crate::modules::identity::service::start_login(state, purpose, now).await?;
            let mut ok = PbOutcome::ok(&outcome.view, request_id);
            if let PbOutcome::Ok(ok) = &mut ok {
                ok.browser_nonce = Some(outcome.browser_nonce);
            }
            Ok(ok)
        }
        "AuthService/CompleteEnterpriseLogin" => {
            let request: v1::CompleteEnterpriseLoginRequest = decode(body)?;
            let browser_nonce = metadata.browser_nonce.as_deref().unwrap_or_default();
            let response = crate::modules::identity::service::complete_enterprise_login(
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
            let response = crate::modules::identity::service::begin_totp_binding(
                state,
                &request.challenge,
                now,
            )
            .await?;
            Ok(PbOutcome::ok(&response, request_id))
        }
        "AuthService/VerifyTotp" => {
            let request: v1::VerifyTotpRequest = decode(body)?;
            let issued = crate::modules::identity::service::verify_totp(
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
            crate::modules::identity::service::logout(state, &session.token).await?;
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
            let view = crate::modules::identity::service::session_view_for(state, &session).await?;
            Ok(PbOutcome::ok(&view, request_id))
        }

        // ── AccessService ────────────────────────────────────────────────
        "AccessService/Apply" => {
            let request: v1::ApplyRequest = decode(body)?;
            let response = crate::modules::identity::access::apply_in_department(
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
            let response = crate::modules::identity::access::get_application(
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
            let response = crate::modules::organization::service::list(
                state,
                principal.as_ref(),
                &request,
                now,
            )
            .await?;
            Ok(PbOutcome::ok(&response, request_id))
        }
        "AccessService/ListApplications" => {
            let request: v1::ListAccessApplicationsRequest = decode(body)?;
            let session = resolve_session(state, metadata, now).await?;
            let principal = principal_for(state, &session).await?;
            let response =
                crate::modules::identity::access::list_applications(state, &principal, &request)
                    .await?;
            Ok(PbOutcome::ok(&response, request_id))
        }
        // ── IamService ───────────────────────────────────────────────────
        "IamService/ListUsers" => {
            let request: v1::ListUsersRequest = decode(body)?;
            let session = resolve_session(state, metadata, now).await?;
            let principal = principal_for(state, &session).await?;
            let response = crate::modules::iam::service::list_users(
                state,
                &principal,
                request.page_size,
                &request.page_token,
            )
            .await?;
            Ok(PbOutcome::ok(&response, request_id))
        }
        "IamService/ListRoles" => {
            let request: v1::ListRolesRequest = decode(body)?;
            let session = resolve_session(state, metadata, now).await?;
            let principal = principal_for(state, &session).await?;
            let response = crate::modules::iam::service::list_roles(
                state,
                &principal,
                request.page_size,
                &request.page_token,
            )
            .await?;
            Ok(PbOutcome::ok(&response, request_id))
        }
        "IamService/ListPermissions" => {
            let request: v1::ListPermissionsRequest = decode(body)?;
            let session = resolve_session(state, metadata, now).await?;
            let principal = principal_for(state, &session).await?;
            let response = crate::modules::iam::service::list_permissions(
                &principal,
                request.page_size,
                &request.page_token,
            )?;
            Ok(PbOutcome::ok(&response, request_id))
        }
        "IamService/ListApiResources" => {
            let session = resolve_session(state, metadata, now).await?;
            let principal = principal_for(state, &session).await?;
            let _: v1::ListApiResourcesRequest = decode(body)?;
            let response = crate::modules::iam::service::list_api_resources(&principal)?;
            Ok(PbOutcome::ok(&response, request_id))
        }
        "IamService/ListMenuRules" => {
            let _: v1::ListMenuRulesRequest = decode(body)?;
            let session = resolve_session(state, metadata, now).await?;
            principal_for(state, &session).await?;
            let response = crate::modules::iam::menu_rules::list(state).await?;
            Ok(PbOutcome::ok(&response, request_id))
        }
        "RateLimitService/ListRules" => {
            let session = resolve_session(state, metadata, now).await?;
            let principal = principal_for(state, &session).await?;
            let _: v1::ListRateLimitRulesRequest = decode(body)?;
            let response =
                crate::modules::quota::service::list_rules(state, &principal, &session.token)
                    .await?;
            Ok(PbOutcome::ok(&response, request_id))
        }
        "RateLimitService/GetRule" => {
            let session = resolve_session(state, metadata, now).await?;
            let principal = principal_for(state, &session).await?;
            let request: v1::GetRateLimitRuleRequest = decode(body)?;
            let response = crate::modules::quota::service::get_rule(
                state,
                &principal,
                &session.token,
                &request,
            )
            .await?;
            Ok(PbOutcome::ok(&response, request_id))
        }
        "RateLimitService/SetDefaultRule" => {
            let session = resolve_session(state, metadata, now).await?;
            check_write_binding(state, metadata, &session)?;
            let principal = principal_for(state, &session).await?;
            let request: v1::SetDefaultRateLimitRuleRequest = decode(body)?;
            let response = crate::modules::quota::service::set_default_rule(
                state,
                &principal,
                &session.token,
                &request,
            )
            .await?;
            Ok(PbOutcome::ok(&response, request_id))
        }
        "RateLimitService/SetRule" => {
            let session = resolve_session(state, metadata, now).await?;
            check_write_binding(state, metadata, &session)?;
            let principal = principal_for(state, &session).await?;
            let request: v1::SetRateLimitRuleRequest = decode(body)?;
            let response = crate::modules::quota::service::set_rule(
                state,
                &principal,
                &session.token,
                &request,
            )
            .await?;
            Ok(PbOutcome::ok(&response, request_id))
        }
        rpc if rpc.starts_with("ObservabilityService/") => {
            let session = resolve_session(state, metadata, now).await?;
            let principal = principal_for(state, &session).await?;
            let name = rpc.trim_start_matches("ObservabilityService/");
            if name.contains("Alert") {
                if name == "PreviewAlertRule" {
                    check_write_binding(state, metadata, &session)?;
                }
                let result = crate::modules::observability::alert_read(
                    state,
                    &principal,
                    &session.token,
                    name,
                    &decode(body)?,
                )
                .await?;
                Ok(PbOutcome::ok(&result, request_id))
            } else {
                let result = crate::modules::observability::monitor(
                    state,
                    &principal,
                    &session.token,
                    name,
                    &decode(body)?,
                    None,
                )
                .await?;
                Ok(PbOutcome::ok(&result, request_id))
            }
        }
        "AuditService/ListIncidents" => {
            let session = resolve_session(state, metadata, now).await?;
            let principal = principal_for(state, &session).await?;
            let response = crate::modules::incident::service::list(
                state,
                &principal,
                &session.token,
                &decode(body)?,
            )
            .await?;
            Ok(PbOutcome::ok(&response, request_id))
        }
        "AuditService/GetIncident" => {
            let session = resolve_session(state, metadata, now).await?;
            let principal = principal_for(state, &session).await?;
            let response = crate::modules::incident::service::get(
                state,
                &principal,
                &session.token,
                &decode(body)?,
            )
            .await?;
            Ok(PbOutcome::ok(&response, request_id))
        }
        "AuditService/ListEvents" => {
            let session = resolve_session(state, metadata, now).await?;
            let principal = principal_for(state, &session).await?;
            let request: v1::ListEventsRequest = decode(body)?;
            let response = crate::modules::audit::service::list_events(
                state,
                &principal,
                &session.token,
                &request,
            )
            .await?;
            Ok(PbOutcome::ok(&response, request_id))
        }
        "SecurityService/ListStepUpPolicies" => {
            let _: v1::ListStepUpPoliciesRequest = decode(body)?;
            let session = resolve_session(state, metadata, now).await?;
            let principal = principal_for(state, &session).await?;
            let response = crate::modules::iam::security::list_step_up_policies(
                state,
                &principal,
                &session.token,
            )
            .await?;
            Ok(PbOutcome::ok(&response, request_id))
        }
        "SecurityService/VerifyStepUp" => {
            let request: v1::VerifyStepUpRequest = decode(body)?;
            let session = resolve_session(state, metadata, now).await?;
            check_write_binding(state, metadata, &session)?;
            let principal = principal_for(state, &session).await?;
            let response = crate::modules::iam::security::verify_step_up(
                state,
                &principal,
                &session.token,
                &request,
            )?;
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
    use crate::modules::identity::service::replacement;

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
        ($operation:path, $input:ident, $write:literal $(, $family:ident)?) => {{
            if $write {
                check_write_binding(state, metadata, &session)?;
            }
            let input: v1::$input = decode(body)?;
            let response = $operation(state, &principal, &session.token, &input
                $(, crate::shared::integration::IntegrationFamily::$family)?).await?;
            Ok(PbOutcome::ok(&response, request_id))
        }};
    }
    crate::http::channels::dispatch_integration!(method, invoke)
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

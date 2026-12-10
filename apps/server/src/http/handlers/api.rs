//! HTTP transport for the v0.1 admin API.
//!
//! Handlers parse the `ProtoJSON` body, enforce the single-app rate limit,
//! resolve the session credential and CSRF token, delegate to the
//! [`crate::service`] layer, and shape the unified `{code, msg, data}` envelope.
//! Laravel's kernel supplies the `X-Request-Id` response header.

use laravel::{
    cookie::{Cookie, SameSite},
    http::{IntoResponse, Json, Request, Response},
    prelude::Inject,
};
use serde::de::DeserializeOwned;
use serde_json::{Value, json};
use subtle::ConstantTimeEq;

pub use crate::routes::api::register;
use crate::{
    domain::{ApiError, BusinessCode, FieldError},
    proto::admin::v1,
    service::{self, AppState},
    store::{SessionLookup, SessionRecord},
};

/// The session credential cookie name.
pub(crate) const SESSION_COOKIE: &str = "wb_session";
/// The readable CSRF token cookie name.
pub(crate) const CSRF_COOKIE: &str = "XSRF-TOKEN";
/// The browser-bound login nonce cookie name.
pub(crate) const LOGIN_NONCE_COOKIE: &str = "wb_login_nonce";

// ── Response shaping ───────────────────────────────────────────────────────

/// Builds the success envelope.
#[allow(
    clippy::needless_pass_by_value,
    reason = "the value is moved into the JSON envelope"
)]
fn success(data: Value) -> Response {
    Json(json!({ "code": 200, "msg": "ok", "data": data })).into_response()
}

/// Builds an error envelope with the matching HTTP status and, for rate
/// limits, the `Retry-After` header.
#[allow(
    clippy::needless_pass_by_value,
    reason = "the error is read for status, headers, and the JSON envelope"
)]
fn error(err: ApiError) -> Response {
    let status = err.code().http_status();
    let body = match err.data() {
        Some(data) => json!({ "code": err.business_code(), "msg": err.msg(), "data": data }),
        None => json!({ "code": err.business_code(), "msg": err.msg() }),
    };
    let mut response: Response = Json(body).into_response().with_status(status);
    if let Some(seconds) = err.retry_after_seconds() {
        response = response.with_header("retry-after", seconds.to_string());
    }
    response
}

/// Builds the four-field session view JSON, always emitting an array for
/// `permissions` (even when empty).
fn session_data(
    session_id: &str,
    user_id: &str,
    permissions: &[String],
    expires_at: &str,
) -> Value {
    json!({
        "sessionId": session_id,
        "userId": user_id,
        "permissions": permissions,
        "expiresAt": expires_at,
    })
}

/// Parses the request JSON body into `T`, mapping failures to `invalid_field`.
fn parse_body<T: DeserializeOwned>(request: &Request) -> Result<T, ApiError> {
    let bytes = request.content().ok_or_else(|| {
        ApiError::invalid_field(vec![FieldError {
            field: "body",
            reason: "required",
        }])
    })?;
    serde_json::from_slice(bytes).map_err(|_| {
        ApiError::invalid_field(vec![FieldError {
            field: "body",
            reason: "invalid_json",
        }])
    })
}

// ── Guards ─────────────────────────────────────────────────────────────────

/// Applies the single-app rate limit, returning an error response when denied
/// or when the shared Redis bucket is unavailable (fail-closed `503`).
async fn check_rate_limit(app: &AppState) -> Option<Response> {
    match app
        .ratelimiter
        .check(&app.config.rate_limit_namespace, app.now())
        .await
    {
        Ok(decision) if decision.allowed => None,
        Ok(decision) => Some(error(ApiError::rate_limited(decision.retry_after_seconds))),
        Err(err) => Some(error(err)),
    }
}

/// Resolves the session credential from the cookie.
async fn resolve_session(app: &AppState, request: &Request) -> Result<SessionRecord, ApiError> {
    let token = request
        .cookie(SESSION_COOKIE)
        .ok_or_else(|| ApiError::new(BusinessCode::Unauthenticated))?;
    match app.store.lookup_session(&token, app.now()).await? {
        SessionLookup::Active(session) => Ok(session),
        SessionLookup::Expired => Err(ApiError::new(BusinessCode::SessionExpired)),
        SessionLookup::Missing => Err(ApiError::new(BusinessCode::Unauthenticated)),
    }
}

/// Verifies the CSRF token for a write request bound to a session.
fn check_csrf(request: &Request, session: &SessionRecord) -> Result<(), ApiError> {
    let provided = request
        .header("x-csrf-token")
        .or_else(|| request.header("x-xsrf-token"));
    let Some(provided) = provided else {
        return Err(ApiError::new(BusinessCode::Unauthenticated));
    };
    if provided
        .as_bytes()
        .ct_eq(session.csrf_token.as_bytes())
        .into()
    {
        Ok(())
    } else {
        Err(ApiError::new(BusinessCode::Unauthenticated))
    }
}

/// Verifies that a write request is same-origin against the configured public
/// origin. A missing or mismatched `Origin` header is rejected fail-closed.
fn check_origin(app: &AppState, request: &Request) -> Result<(), ApiError> {
    let Some(expected) = app.config.public_origin.as_deref() else {
        return Err(ApiError::new(BusinessCode::Unauthenticated));
    };
    if request
        .header("origin")
        .is_some_and(|origin| origin == expected)
    {
        Ok(())
    } else {
        Err(ApiError::new(BusinessCode::Unauthenticated))
    }
}

/// The full write binding: same-origin plus the session's CSRF token.
fn check_write_binding(
    app: &AppState,
    request: &Request,
    session: &SessionRecord,
) -> Result<(), ApiError> {
    check_origin(app, request)?;
    check_csrf(request, session)
}

/// The session credential cookie.
pub(crate) fn session_cookie(value: &str, secure: bool) -> Cookie {
    Cookie::new(SESSION_COOKIE, value)
        .path("/")
        .http_only(true)
        .same_site(SameSite::Lax)
        .secure(secure)
}

/// The readable CSRF token cookie.
pub(crate) fn csrf_cookie(value: &str) -> Cookie {
    Cookie::new(CSRF_COOKIE, value)
        .path("/")
        .http_only(false)
        .same_site(SameSite::Lax)
}

/// The session-cookie deletion instruction, with the same path, security,
/// `HttpOnly`, and `SameSite` scope the credential was issued with.
pub(crate) fn session_removal_cookie(secure: bool) -> Cookie {
    Cookie::new(SESSION_COOKIE, "")
        .path("/")
        .http_only(true)
        .same_site(SameSite::Lax)
        .secure(secure)
}

/// The CSRF-cookie deletion instruction, matching [`csrf_cookie`]'s scope.
pub(crate) fn csrf_removal_cookie() -> Cookie {
    Cookie::new(CSRF_COOKIE, "")
        .path("/")
        .http_only(false)
        .same_site(SameSite::Lax)
}

/// The browser-bound login nonce cookie.
pub(crate) fn login_nonce_cookie(value: &str, secure: bool) -> Cookie {
    Cookie::new(LOGIN_NONCE_COOKIE, value)
        .path("/")
        .secure(secure)
        .http_only(true)
        .same_site(SameSite::Lax)
}

// ── AuthService ────────────────────────────────────────────────────────────

pub(crate) async fn start_login(app: Inject<AppState>, request: Request) -> Response {
    let now = app.now();
    if let Some(response) = check_rate_limit(&app).await {
        return response;
    }
    let body: v1::StartLoginRequest = match parse_body(&request) {
        Ok(body) => body,
        Err(err) => return error(err),
    };
    let purpose = v1::LoginPurpose::try_from(body.purpose).unwrap_or_default();
    match service::auth::start_login(&app, purpose, now).await {
        Ok(outcome) => {
            success(serde_json::to_value(&outcome.view).unwrap_or(Value::Null)).with_cookie(
                login_nonce_cookie(&outcome.browser_nonce, app.config.secure_cookies),
            )
        }
        Err(err) => error(err),
    }
}

pub(crate) async fn complete_enterprise_login(app: Inject<AppState>, request: Request) -> Response {
    let now = app.now();
    if let Some(response) = check_rate_limit(&app).await {
        return response;
    }
    let body: v1::CompleteEnterpriseLoginRequest = match parse_body(&request) {
        Ok(body) => body,
        Err(err) => return error(err),
    };
    let browser_nonce = request.cookie(LOGIN_NONCE_COOKIE).unwrap_or_default();
    match service::auth::complete_enterprise_login(
        &app,
        &body.state,
        &browser_nonce,
        &body.code,
        now,
    )
    .await
    {
        Ok(response) => success(serde_json::to_value(&response).unwrap_or(Value::Null))
            .without_cookie(LOGIN_NONCE_COOKIE),
        Err(err) => error(err),
    }
}

pub(crate) async fn begin_totp_binding(app: Inject<AppState>, request: Request) -> Response {
    let now = app.now();
    if let Some(response) = check_rate_limit(&app).await {
        return response;
    }
    let body: v1::BeginTotpBindingRequest = match parse_body(&request) {
        Ok(body) => body,
        Err(err) => return error(err),
    };
    match service::auth::begin_totp_binding(&app, &body.challenge, now).await {
        Ok(response) => success(serde_json::to_value(&response).unwrap_or(Value::Null)),
        Err(err) => error(err),
    }
}

pub(crate) async fn verify_totp(app: Inject<AppState>, request: Request) -> Response {
    let now = app.now();
    if let Some(response) = check_rate_limit(&app).await {
        return response;
    }
    let body: v1::VerifyTotpRequest = match parse_body(&request) {
        Ok(body) => body,
        Err(err) => return error(err),
    };
    let request_id = request.id().unwrap_or_default();
    match service::auth::verify_totp(&app, &body.challenge, &body.code, now, request_id).await {
        Ok(issued) => {
            let data = session_data(
                &issued.view.session_id,
                &issued.view.user_id,
                &issued.view.permissions,
                &issued.view.expires_at,
            );
            success(data)
                .with_cookie(session_cookie(
                    &issued.credential,
                    app.config.secure_cookies,
                ))
                .with_cookie(csrf_cookie(&issued.csrf_token))
        }
        Err(err) => error(err),
    }
}

pub(crate) async fn logout(app: Inject<AppState>, request: Request) -> Response {
    if let Some(response) = check_rate_limit(&app).await {
        return response;
    }
    let session = match resolve_session(&app, &request).await {
        Ok(session) => session,
        Err(err) => return error(err),
    };
    if let Err(err) = check_write_binding(&app, &request, &session) {
        return error(err);
    }
    // A logout that cannot confirm server-side revocation must not claim success
    // or clear the client credential (old credentials would remain valid).
    if let Err(err) = service::auth::logout(&app, &session.token).await {
        return error(err);
    }
    success(json!({}))
        .without_cookie(session_removal_cookie(app.config.secure_cookies))
        .without_cookie(csrf_removal_cookie())
}

pub(crate) async fn get_session(app: Inject<AppState>, request: Request) -> Response {
    if let Some(response) = check_rate_limit(&app).await {
        return response;
    }
    let session = match resolve_session(&app, &request).await {
        Ok(session) => session,
        Err(err) => return error(err),
    };
    let view = match service::auth::session_view_for(&app, &session).await {
        Ok(view) => view,
        Err(err) => return error(err),
    };
    success(session_data(
        &view.session_id,
        &view.user_id,
        &view.permissions,
        &view.expires_at,
    ))
}

// ── AccessService ──────────────────────────────────────────────────────────

pub(crate) async fn apply(app: Inject<AppState>, request: Request) -> Response {
    let now = app.now();
    if let Some(response) = check_rate_limit(&app).await {
        return response;
    }
    let body: v1::ApplyRequest = match parse_body(&request) {
        Ok(body) => body,
        Err(err) => return error(err),
    };
    match service::access::apply(&app, &body.application_proof, &body.display_name, now).await {
        Ok(response) => success(serde_json::to_value(&response).unwrap_or(Value::Null)),
        Err(err) => error(err),
    }
}

pub(crate) async fn get_application(app: Inject<AppState>, request: Request) -> Response {
    let now = app.now();
    if let Some(response) = check_rate_limit(&app).await {
        return response;
    }
    let body: v1::GetApplicationRequest = match parse_body(&request) {
        Ok(body) => body,
        Err(err) => return error(err),
    };
    // A dependency failure reading the session surfaces as `503`; an absent or
    // expired session falls through to the proof-based (anonymous) path.
    let session = match resolve_session(&app, &request).await {
        Ok(session) => Some(session),
        Err(err)
            if matches!(
                err.code(),
                BusinessCode::Unauthenticated | BusinessCode::SessionExpired
            ) =>
        {
            None
        }
        Err(err) => return error(err),
    };
    let principal = match session.as_ref() {
        Some(session) => Some(match service::resolve_principal(&app, session).await {
            Ok(principal) => principal,
            Err(err) => return error(err),
        }),
        None => None,
    };
    let application_id = empty_to_none(&body.application_id);
    let proof = empty_to_none(&body.application_proof);
    match service::access::get_application(&app, application_id, proof, principal.as_ref(), now)
        .await
    {
        Ok(response) => success(serde_json::to_value(&response).unwrap_or(Value::Null)),
        Err(err) => error(err),
    }
}

pub(crate) async fn review(app: Inject<AppState>, request: Request) -> Response {
    let now = app.now();
    if let Some(response) = check_rate_limit(&app).await {
        return response;
    }
    let body: v1::ReviewRequest = match parse_body(&request) {
        Ok(body) => body,
        Err(err) => return error(err),
    };
    let session = match resolve_session(&app, &request).await {
        Ok(session) => session,
        Err(err) => return error(err),
    };
    if let Err(err) = check_write_binding(&app, &request, &session) {
        return error(err);
    }
    let principal = match service::resolve_principal(&app, &session).await {
        Ok(principal) => principal,
        Err(err) => return error(err),
    };
    let role_id = body.role_id.as_deref().filter(|role| !role.is_empty());
    let note = body.note.as_deref().filter(|note| !note.is_empty());
    let confirmation_token = body
        .confirmation_token
        .as_deref()
        .filter(|token| !token.is_empty());
    let decision = v1::ReviewDecision::try_from(body.decision).unwrap_or_default();
    match service::access::review(
        &app,
        &principal,
        &session.token,
        &body.application_id,
        decision,
        role_id,
        note,
        body.expected_revision,
        confirmation_token,
        now,
    )
    .await
    {
        Ok(response) => success(json!({
            "status": status_name(response.status),
            "roleAssigned": response.role_assigned,
            "revision": response.revision.to_string(),
        })),
        Err(err) => error(err),
    }
}

// ── IamService ─────────────────────────────────────────────────────────────

pub(crate) async fn list_users(app: Inject<AppState>, request: Request) -> Response {
    if let Some(response) = check_rate_limit(&app).await {
        return response;
    }
    let session = match resolve_session(&app, &request).await {
        Ok(session) => session,
        Err(err) => return error(err),
    };
    let body: v1::ListUsersRequest = match parse_body(&request) {
        Ok(body) => body,
        Err(err) => return error(err),
    };
    let principal = match service::resolve_principal(&app, &session).await {
        Ok(principal) => principal,
        Err(err) => return error(err),
    };
    match service::iam::list_users(&app, &principal, body.page_size, &body.page_token).await {
        Ok(response) => success(json!({
            "items": serde_json::to_value(&response.items).unwrap_or(Value::Null),
            "nextPageToken": response.next_page_token,
        })),
        Err(err) => error(err),
    }
}

pub(crate) async fn list_roles(app: Inject<AppState>, request: Request) -> Response {
    if let Some(response) = check_rate_limit(&app).await {
        return response;
    }
    let session = match resolve_session(&app, &request).await {
        Ok(session) => session,
        Err(err) => return error(err),
    };
    let body: v1::ListRolesRequest = match parse_body(&request) {
        Ok(body) => body,
        Err(err) => return error(err),
    };
    let principal = match service::resolve_principal(&app, &session).await {
        Ok(principal) => principal,
        Err(err) => return error(err),
    };
    match service::iam::list_roles(&app, &principal, body.page_size, &body.page_token).await {
        Ok(response) => success(json!({
            "items": serde_json::to_value(&response.items).unwrap_or(Value::Null),
            "nextPageToken": response.next_page_token,
        })),
        Err(err) => error(err),
    }
}

pub(crate) async fn list_permissions(app: Inject<AppState>, request: Request) -> Response {
    if let Some(response) = check_rate_limit(&app).await {
        return response;
    }
    let session = match resolve_session(&app, &request).await {
        Ok(session) => session,
        Err(err) => return error(err),
    };
    let body: v1::ListPermissionsRequest = match parse_body(&request) {
        Ok(body) => body,
        Err(err) => return error(err),
    };
    let principal = match service::resolve_principal(&app, &session).await {
        Ok(principal) => principal,
        Err(err) => return error(err),
    };
    match service::iam::list_permissions(&principal, body.page_size, &body.page_token) {
        Ok(response) => success(json!({
            "items": serde_json::to_value(&response.items).unwrap_or(Value::Null),
            "nextPageToken": response.next_page_token,
        })),
        Err(err) => error(err),
    }
}

pub(crate) async fn set_role_permissions(app: Inject<AppState>, request: Request) -> Response {
    let now = app.now();
    if let Some(response) = check_rate_limit(&app).await {
        return response;
    }
    let body: v1::SetRolePermissionsRequest = match parse_body(&request) {
        Ok(body) => body,
        Err(err) => return error(err),
    };
    let session = match resolve_session(&app, &request).await {
        Ok(session) => session,
        Err(err) => return error(err),
    };
    if let Err(err) = check_write_binding(&app, &request, &session) {
        return error(err);
    }
    let principal = match service::resolve_principal(&app, &session).await {
        Ok(principal) => principal,
        Err(err) => return error(err),
    };
    match service::iam::set_role_permissions(&app, &principal, &session.token, &body, now).await {
        Ok(response) => success(json!({
            "revision": response.revision.to_string(),
            "permissions": response.permissions,
        })),
        Err(err) => error(err),
    }
}

pub(crate) async fn assign_role(app: Inject<AppState>, request: Request) -> Response {
    let now = app.now();
    if let Some(response) = check_rate_limit(&app).await {
        return response;
    }
    let body: v1::AssignRoleRequest = match parse_body(&request) {
        Ok(body) => body,
        Err(err) => return error(err),
    };
    let session = match resolve_session(&app, &request).await {
        Ok(session) => session,
        Err(err) => return error(err),
    };
    if let Err(err) = check_write_binding(&app, &request, &session) {
        return error(err);
    }
    let principal = match service::resolve_principal(&app, &session).await {
        Ok(principal) => principal,
        Err(err) => return error(err),
    };
    match service::iam::assign_role(&app, &principal, &session.token, &body, now).await {
        Ok(response) => success(json!({
            "revision": response.revision.to_string(),
            "roleIds": response.role_ids,
        })),
        Err(err) => error(err),
    }
}

pub(crate) async fn verify_step_up(app: Inject<AppState>, request: Request) -> Response {
    if let Some(response) = check_rate_limit(&app).await {
        return response;
    }
    let body: v1::VerifyStepUpRequest = match parse_body(&request) {
        Ok(body) => body,
        Err(err) => return error(err),
    };
    let session = match resolve_session(&app, &request).await {
        Ok(session) => session,
        Err(err) => return error(err),
    };
    if let Err(err) = check_write_binding(&app, &request, &session) {
        return error(err);
    }
    let principal = match service::resolve_principal(&app, &session).await {
        Ok(principal) => principal,
        Err(err) => return error(err),
    };
    match service::security::verify_step_up(&app, &principal, &session.token, &body).await {
        Ok(response) => success(
            json!({"stepUpToken": response.step_up_token, "expiresAt": response.expires_at}),
        ),
        Err(err) => error(err),
    }
}

pub(crate) async fn list_step_up_policies(app: Inject<AppState>, request: Request) -> Response {
    if let Some(response) = check_rate_limit(&app).await {
        return response;
    }
    if let Err(err) = parse_body::<v1::ListStepUpPoliciesRequest>(&request) {
        return error(err);
    }
    let session = match resolve_session(&app, &request).await {
        Ok(session) => session,
        Err(err) => return error(err),
    };
    let principal = match service::resolve_principal(&app, &session).await {
        Ok(principal) => principal,
        Err(err) => return error(err),
    };
    match service::security::list_step_up_policies(&app, &principal, &session.token).await {
        Ok(response) => success(json!({
            "items": response.items.iter().map(step_up_policy_json).collect::<Vec<_>>(),
        })),
        Err(err) => error(err),
    }
}

pub(crate) async fn set_step_up_policy(app: Inject<AppState>, request: Request) -> Response {
    if let Some(response) = check_rate_limit(&app).await {
        return response;
    }
    let body: v1::SetStepUpPolicyRequest = match parse_body(&request) {
        Ok(body) => body,
        Err(err) => return error(err),
    };
    let session = match resolve_session(&app, &request).await {
        Ok(session) => session,
        Err(err) => return error(err),
    };
    if let Err(err) = check_write_binding(&app, &request, &session) {
        return error(err);
    }
    let principal = match service::resolve_principal(&app, &session).await {
        Ok(principal) => principal,
        Err(err) => return error(err),
    };
    match service::security::set_step_up_policy(&app, &principal, &session.token, &body).await {
        Ok(response) => success(step_up_policy_json(&response)),
        Err(err) => error(err),
    }
}

fn step_up_policy_json(item: &v1::StepUpPolicyItem) -> Value {
    json!({
        "operation": v1::StepUpOperation::try_from(item.operation)
            .unwrap_or(v1::StepUpOperation::Unspecified).as_str_name(),
        "required": item.required,
        "ttlSeconds": item.ttl_seconds,
        "revision": item.revision.to_string(),
    })
}

// ── Helpers ────────────────────────────────────────────────────────────────

/// Converts an empty string to `None` for optional request fields.
fn empty_to_none(value: &str) -> Option<&str> {
    if value.is_empty() { None } else { Some(value) }
}

/// The wire name of a raw `i32` application status.
fn status_name(status: i32) -> &'static str {
    v1::ApplicationStatus::try_from(status).map_or("APPLICATION_STATUS_UNSPECIFIED", |status| {
        status.as_str_name()
    })
}

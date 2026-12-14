//! HTTP transport for the v0.1 admin API.
//!
//! Handlers parse the `ProtoJSON` body, enforce the interface rate limit,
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

pub use crate::routes::api::register;
use crate::{
    domain::{ApiError, BusinessCode, FieldError, quota::Endpoint},
    http::errors,
    proto::admin::v1,
    service::{self, AppState},
    store::SessionRecord,
};

/// The session credential cookie name.
pub(crate) const SESSION_COOKIE: &str = "wb_session";
/// The readable CSRF token cookie name.
pub(crate) const CSRF_COOKIE: &str = "XSRF-TOKEN";
/// The browser-bound login nonce cookie name.
pub(crate) const LOGIN_NONCE_COOKIE: &str = "wb_login_nonce";
pub(crate) const TOTP_REPLACEMENT_NONCE_COOKIE: &str = "wb_totp_replacement_nonce";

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
    let mut response = errors::json(&err).into_response().with_status(status);
    errors::mark_encoded(&mut response);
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

/// Applies the interface rate limit and shapes any refusal as JSON.
async fn check_rate_limit(app: &AppState, request: &Request) -> Option<Response> {
    let Some(endpoint) = Endpoint::from_json_path(request.path()) else {
        return Some(error(ApiError::new(BusinessCode::NotFound)));
    };
    service::guards::check_rate_limit(
        app,
        endpoint,
        request.cookie(SESSION_COOKIE).as_deref(),
        request.header("sec-fetch-site"),
        app.now(),
    )
    .await
    .err()
    .map(error)
}

/// Resolves the session from its cookie.
async fn resolve_session(app: &AppState, request: &Request) -> Result<SessionRecord, ApiError> {
    let token = request.cookie(SESSION_COOKIE);
    service::guards::resolve_session(app, token.as_deref(), app.now()).await
}

fn check_write_binding(
    app: &AppState,
    request: &Request,
    session: &SessionRecord,
) -> Result<(), ApiError> {
    service::guards::check_write_binding(
        app,
        request.header("origin"),
        request
            .header("x-csrf-token")
            .or_else(|| request.header("x-xsrf-token")),
        session,
    )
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
    auth_nonce_cookie(LOGIN_NONCE_COOKIE, value, secure)
}

pub(crate) fn auth_nonce_cookie(name: &str, value: &str, secure: bool) -> Cookie {
    Cookie::new(name, value)
        .path("/")
        .secure(secure)
        .http_only(true)
        .same_site(SameSite::Lax)
}

// ── AuthService ────────────────────────────────────────────────────────────

pub(crate) async fn start_login(app: Inject<AppState>, request: Request) -> Response {
    let now = app.now();
    if let Some(response) = check_rate_limit(&app, &request).await {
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
    if let Some(response) = check_rate_limit(&app, &request).await {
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
    if let Some(response) = check_rate_limit(&app, &request).await {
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
    if let Some(response) = check_rate_limit(&app, &request).await {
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

pub(crate) async fn dispatch_totp_replacement(
    app: Inject<AppState>,
    request: Request,
    method: &str,
) -> Response {
    if let Some(response) = check_rate_limit(&app, &request).await {
        return response;
    }
    match totp_replacement(&app, &request, method).await {
        Ok(response) => response.with_header("cache-control", "no-store"),
        Err(err) => error(err).with_header("cache-control", "no-store"),
    }
}

async fn totp_replacement(
    app: &AppState,
    request: &Request,
    method: &str,
) -> Result<Response, ApiError> {
    use service::auth::replacement;

    let session = resolve_session(app, request).await?;
    check_write_binding(app, request, &session)?;
    let now = app.now();
    match method {
        "AuthService/StartTotpReplacement" => {
            let _: v1::StartTotpReplacementRequest = parse_body(request)?;
            let start = replacement::start(app, &session, now).await?;
            Ok(
                success(serde_json::to_value(start.view).unwrap_or(Value::Null)).with_cookie(
                    auth_nonce_cookie(
                        TOTP_REPLACEMENT_NONCE_COOKIE,
                        &start.browser_nonce,
                        app.config.secure_cookies,
                    ),
                ),
            )
        }
        "AuthService/VerifyTotpReplacementIdentity" => {
            let input = parse_body(request)?;
            let nonce = request
                .cookie(TOTP_REPLACEMENT_NONCE_COOKIE)
                .unwrap_or_default();
            let view = replacement::verify_identity(app, &session, &nonce, &input, now).await?;
            Ok(
                success(serde_json::to_value(view).unwrap_or(Value::Null)).without_cookie(
                    auth_nonce_cookie(TOTP_REPLACEMENT_NONCE_COOKIE, "", app.config.secure_cookies),
                ),
            )
        }
        "AuthService/BeginTotpReplacement" => {
            let input = parse_body(request)?;
            let view = replacement::begin(app, &session, &input, now).await?;
            Ok(success(serde_json::to_value(view).unwrap_or(Value::Null)))
        }
        _ => Err(ApiError::new(BusinessCode::NotFound)),
    }
}

pub(crate) async fn dispatch_profile_email(
    app: Inject<AppState>,
    request: Request,
    method: &str,
) -> Response {
    if let Some(response) = check_rate_limit(&app, &request).await {
        return response;
    }
    match profile_email(&app, &request, method).await {
        Ok(response) => response.with_header("cache-control", "no-store"),
        Err(err) => error(err).with_header("cache-control", "no-store"),
    }
}

async fn profile_email(
    app: &AppState,
    request: &Request,
    method: &str,
) -> Result<Response, ApiError> {
    let session = resolve_session(app, request).await?;
    match method {
        "ProfileService/GetEmail" => {
            let _: v1::GetProfileEmailRequest = parse_body(request)?;
            let view = service::profile_email::get(app, &session).await?;
            Ok(success(serde_json::to_value(view).unwrap_or(Value::Null)))
        }
        "ProfileService/SendEmailCode" => {
            check_write_binding(app, request, &session)?;
            let body = parse_body(request)?;
            let view = service::profile_email::send(app, &session, &body, app.now()).await?;
            Ok(success(serde_json::to_value(view).unwrap_or(Value::Null)))
        }
        _ => Err(ApiError::new(BusinessCode::NotFound)),
    }
}

pub(crate) async fn confirm_profile_email(app: Inject<AppState>, request: Request) -> Response {
    audited_write(
        &app,
        &request,
        crate::domain::audit::SensitiveOperation::ConfirmProfileEmail,
        service::profile_email::confirm,
        |view| serde_json::to_value(view).unwrap_or(Value::Null),
    )
    .await
    .with_header("cache-control", "no-store")
}

pub(crate) async fn confirm_totp_replacement(app: Inject<AppState>, request: Request) -> Response {
    audited_write(
        &app,
        &request,
        crate::domain::audit::SensitiveOperation::ConfirmTotpReplacement,
        service::auth::replacement::confirm,
        |_| json!({}),
    )
    .await
    .with_header("cache-control", "no-store")
}

pub(crate) async fn logout(app: Inject<AppState>, request: Request) -> Response {
    if let Some(response) = check_rate_limit(&app, &request).await {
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
    if let Some(response) = check_rate_limit(&app, &request).await {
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
    if let Some(response) = check_rate_limit(&app, &request).await {
        return response;
    }
    let body: v1::ApplyRequest = match parse_body(&request) {
        Ok(body) => body,
        Err(err) => return error(err),
    };
    match service::access::apply_in_department(
        &app,
        &body.application_proof,
        &body.display_name,
        body.department_id.as_deref(),
        now,
    )
    .await
    {
        Ok(response) => success(serde_json::to_value(&response).unwrap_or(Value::Null)),
        Err(err) => error(err),
    }
}

pub(crate) async fn get_application(app: Inject<AppState>, request: Request) -> Response {
    let now = app.now();
    if let Some(response) = check_rate_limit(&app, &request).await {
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

pub(crate) async fn list_departments(app: Inject<AppState>, request: Request) -> Response {
    if let Some(response) = check_rate_limit(&app, &request).await {
        return response;
    }
    let body: v1::ListDepartmentsRequest = match parse_body(&request) {
        Ok(body) => body,
        Err(err) => return error(err),
    };
    let principal = if body.application_proof.is_some() {
        None
    } else {
        let session = match resolve_session(&app, &request).await {
            Ok(session) => session,
            Err(err) => return error(err),
        };
        match service::resolve_principal(&app, &session).await {
            Ok(principal) => Some(principal),
            Err(err) => return error(err),
        }
    };
    match service::departments::list(&app, principal.as_ref(), &body, app.now()).await {
        Ok(response) => success(json!({"items": response.items})),
        Err(err) => error(err),
    }
}

pub(crate) async fn save_department(app: Inject<AppState>, request: Request) -> Response {
    audited_write(
        &app,
        &request,
        crate::domain::audit::SensitiveOperation::SaveDepartment,
        service::departments::save,
        |response| serde_json::to_value(response).unwrap_or(Value::Null),
    )
    .await
}

pub(crate) async fn list_access_applications(app: Inject<AppState>, request: Request) -> Response {
    if let Some(response) = check_rate_limit(&app, &request).await {
        return response;
    }
    let session = match resolve_session(&app, &request).await {
        Ok(session) => session,
        Err(err) => return error(err),
    };
    let principal = match service::resolve_principal(&app, &session).await {
        Ok(principal) => principal,
        Err(err) => return error(err),
    };
    let body = match parse_body(&request) {
        Ok(body) => body,
        Err(err) => return error(err),
    };
    match service::access::list_applications(&app, &principal, &body).await {
        Ok(response) => success(json!({
            "items": response.items,
            "nextPageToken": response.next_page_token
        })),
        Err(err) => error(err),
    }
}

pub(crate) async fn review(app: Inject<AppState>, request: Request) -> Response {
    let now = app.now();
    if let Some(response) = check_rate_limit(&app, &request).await {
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

fn user_json(item: &v1::UserItem) -> Value {
    let mut view = json!(item);
    // JSON clients expect an array even when an approved user has no roles.
    if let Some(view) = view.as_object_mut() {
        view.insert("roleIds".to_owned(), json!(item.role_ids));
    }
    view
}

fn role_json(item: &v1::RoleItem) -> Value {
    let mut view = json!(item);
    if let Some(view) = view.as_object_mut() {
        view.insert("permissions".to_owned(), json!(item.permissions));
    }
    view
}

pub(crate) async fn update_user(app: Inject<AppState>, request: Request) -> Response {
    audited_write(
        &app,
        &request,
        crate::domain::audit::SensitiveOperation::UpdateUser,
        service::user_directory::update,
        |response| user_json(&response),
    )
    .await
}

pub(crate) async fn list_users(app: Inject<AppState>, request: Request) -> Response {
    if let Some(response) = check_rate_limit(&app, &request).await {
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
            "items": response.items.iter().map(user_json).collect::<Vec<_>>(),
            "nextPageToken": response.next_page_token,
        })),
        Err(err) => error(err),
    }
}

pub(crate) async fn list_roles(app: Inject<AppState>, request: Request) -> Response {
    if let Some(response) = check_rate_limit(&app, &request).await {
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
            "items": response.items.iter().map(role_json).collect::<Vec<_>>(),
            "nextPageToken": response.next_page_token,
        })),
        Err(err) => error(err),
    }
}

pub(crate) async fn list_permissions(app: Inject<AppState>, request: Request) -> Response {
    if let Some(response) = check_rate_limit(&app, &request).await {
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

pub(crate) async fn list_api_resources(app: Inject<AppState>, request: Request) -> Response {
    if let Some(response) = check_rate_limit(&app, &request).await {
        return response;
    }
    let session = match resolve_session(&app, &request).await {
        Ok(session) => session,
        Err(err) => return error(err),
    };
    if let Err(err) = parse_body::<v1::ListApiResourcesRequest>(&request) {
        return error(err);
    }
    let principal = match service::resolve_principal(&app, &session).await {
        Ok(principal) => principal,
        Err(err) => return error(err),
    };
    match service::iam::list_api_resources(&principal) {
        Ok(response) => success(json!({ "items": response.items })),
        Err(err) => error(err),
    }
}

pub(crate) async fn list_menu_rules(app: Inject<AppState>, request: Request) -> Response {
    if let Some(response) = check_rate_limit(&app, &request).await {
        return response;
    }
    let result = async {
        let _: v1::ListMenuRulesRequest = parse_body(&request)?;
        let session = resolve_session(&app, &request).await?;
        service::resolve_principal(&app, &session).await?;
        service::menu_rules::list(&app).await
    }
    .await;
    match result {
        Ok(response) => success(json!({ "items": response.items })),
        Err(err) => error(err),
    }
}

pub(crate) async fn save_menu_rule(app: Inject<AppState>, request: Request) -> Response {
    audited_write(
        &app,
        &request,
        crate::domain::audit::SensitiveOperation::SaveMenuRule,
        service::menu_rules::save,
        |response| json!(response),
    )
    .await
}

pub(crate) fn audit_request_id(request: &Request) -> String {
    if let Some(id) = errors::server_request_id(request) {
        return id.to_owned();
    }
    if request.header("x-request-id").is_none()
        && let Some(id) = request.id()
    {
        return id.to_owned();
    }
    laravel::http::RequestId::of(&axum::http::HeaderMap::new())
        .as_str()
        .to_owned()
}

async fn audited_write<Req: DeserializeOwned + service::audit::AuditedInput, Output>(
    app: &AppState,
    request: &Request,
    operation: crate::domain::audit::SensitiveOperation,
    apply: impl AsyncFnOnce(
        &AppState,
        &service::Principal,
        &str,
        &Req,
        time::OffsetDateTime,
        Option<&crate::domain::audit::AuditWrite>,
    ) -> Result<Output, ApiError>,
    render: impl FnOnce(Output) -> Value,
) -> Response {
    let id = audit_request_id(request);
    let Some(endpoint) = Endpoint::from_json_path(request.path()) else {
        return error(ApiError::new(BusinessCode::NotFound));
    };
    let session_token = request.cookie(SESSION_COOKIE);
    let metadata = service::audit::MutationMetadata {
        endpoint,
        request_id: &id,
        session_token: session_token.as_deref(),
        csrf_token: request
            .header("x-csrf-token")
            .or_else(|| request.header("x-xsrf-token")),
        origin: request.header("origin"),
        fetch_site: request.header("sec-fetch-site"),
        now: app.now(),
    };
    let response = match service::audit::execute(
        app,
        metadata,
        operation,
        || parse_body::<Req>(request),
        apply,
    )
    .await
    {
        Ok(output) => success(render(output)),
        Err(err) => error(err),
    };
    response.with_header("x-request-id", id)
}

pub(crate) async fn set_role_permissions(app: Inject<AppState>, request: Request) -> Response {
    audited_write(
        &app,
        &request,
        crate::domain::audit::SensitiveOperation::SetRolePermissions,
        service::iam::set_role_permissions_with_audit,
        |response| {
            let mut view = serde_json::Map::from_iter([
                ("revision".to_owned(), json!(response.revision.to_string())),
                ("permissions".to_owned(), json!(response.permissions)),
            ]);
            if let Some(scope) = response.grant_scope {
                view.insert("grantScope".to_owned(), json!({"roleIds": scope.role_ids}));
            }
            if let Some(scope) = response.rpc_scope {
                view.insert("rpcScope".to_owned(), json!({"rpcNames": scope.rpc_names}));
            }
            Value::Object(view)
        },
    )
    .await
}

pub(crate) async fn assign_role(app: Inject<AppState>, request: Request) -> Response {
    audited_write(
        &app,
        &request,
        crate::domain::audit::SensitiveOperation::AssignRole,
        service::iam::assign_role_with_audit,
        |response| json!({"revision": response.revision.to_string(), "roleIds": response.role_ids}),
    )
    .await
}

pub(crate) async fn verify_step_up(app: Inject<AppState>, request: Request) -> Response {
    if let Some(response) = check_rate_limit(&app, &request).await {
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
    if let Some(response) = check_rate_limit(&app, &request).await {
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
    audited_write(
        &app,
        &request,
        crate::domain::audit::SensitiveOperation::SetStepUpPolicy,
        service::audit::write_step_up_policy,
        |response| step_up_policy_json(&response),
    )
    .await
}

pub(crate) async fn dispatch_integration(
    app: Inject<AppState>,
    request: Request,
    method: &str,
) -> Response {
    use crate::domain::audit::SensitiveOperation;
    match SensitiveOperation::from_rpc(method) {
        Some(SensitiveOperation::SetStorageConfig) => {
            return audited_write(
                &app,
                &request,
                SensitiveOperation::SetStorageConfig,
                service::integration::set_storage_config,
                |response| json!(response),
            )
            .await;
        }
        Some(SensitiveOperation::SaveStorageTopology) => {
            return audited_write(
                &app,
                &request,
                SensitiveOperation::SaveStorageTopology,
                service::integration::topology::save,
                |response| json!(response),
            )
            .await;
        }
        Some(SensitiveOperation::SaveSmsScene) => {
            return audited_write(
                &app,
                &request,
                SensitiveOperation::SaveSmsScene,
                service::integration::sms_scene::save,
                |response| json!(response),
            )
            .await;
        }
        Some(SensitiveOperation::SetNotificationConfig) => {
            return audited_write(
                &app,
                &request,
                SensitiveOperation::SetNotificationConfig,
                service::integration::set_notification_config,
                |response| json!(response),
            )
            .await;
        }
        _ => {}
    }
    if let Some(response) = check_rate_limit(&app, &request).await {
        return response;
    }
    let result = async {
        let session = resolve_session(&app, &request).await?;
        let principal = service::resolve_principal(&app, &session).await?;
        macro_rules! invoke {
            ($operation:ident, $input:ident, $write:literal $(, $family:ident)?) => {{
                if $write {
                    check_write_binding(&app, &request, &session)?;
                }
                let input: v1::$input = parse_body(&request)?;
                let response = service::integration::$operation(&app, &principal, &session.token, &input
                    $(, crate::domain::integration::IntegrationFamily::$family)?).await?;
                serde_json::to_value(response).map_err(|_| ApiError::internal())
            }};
        }
        service::integration::dispatch_integration!(method, invoke)
    }.await;
    match result {
        Ok(value) => success(value),
        Err(err) => error(err),
    }
}

pub(crate) async fn list_incidents(app: Inject<AppState>, request: Request) -> Response {
    if let Some(response) = check_rate_limit(&app, &request).await {
        return response;
    }
    let result = async {
        let session = resolve_session(&app, &request).await?;
        let principal = service::resolve_principal(&app, &session).await?;
        service::ops_admin::list(&app, &principal, &session.token, &parse_body(&request)?).await
    }
    .await;
    match result {
        Ok(response) => match response.next_before_id {
            Some(id) => success(json!({"items": response.items, "nextBeforeId": id})),
            None => success(json!({"items": response.items})),
        },
        Err(err) => error(err),
    }
    .with_header("cache-control", "no-store")
}

pub(crate) async fn get_incident(app: Inject<AppState>, request: Request) -> Response {
    if let Some(response) = check_rate_limit(&app, &request).await {
        return response;
    }
    let result = async {
        let session = resolve_session(&app, &request).await?;
        let principal = service::resolve_principal(&app, &session).await?;
        service::ops_admin::get(&app, &principal, &session.token, &parse_body(&request)?).await
    }
    .await;
    match result {
        Ok(response) => success(json!(response)),
        Err(err) => error(err),
    }
    .with_header("cache-control", "no-store")
}

pub(crate) async fn review_incident(app: Inject<AppState>, request: Request) -> Response {
    audited_write(
        &app,
        &request,
        crate::domain::audit::SensitiveOperation::ReviewIncident,
        service::ops_admin::review,
        |response| json!(response),
    )
    .await
    .with_header("cache-control", "no-store")
}

pub(crate) async fn list_audit_events(app: Inject<AppState>, request: Request) -> Response {
    if let Some(response) = check_rate_limit(&app, &request).await {
        return response;
    }
    let session = match resolve_session(&app, &request).await {
        Ok(session) => session,
        Err(err) => return error(err),
    };
    let principal = match service::resolve_principal(&app, &session).await {
        Ok(principal) => principal,
        Err(err) => return error(err),
    };
    let body: v1::ListEventsRequest = match parse_body(&request) {
        Ok(body) => body,
        Err(err) => return error(err),
    };
    match service::audit::list_events(&app, &principal, &session.token, &body).await {
        Ok(response) => match response.next_before_event_id {
            Some(id) => {
                success(json!({"items": response.items, "nextBeforeEventId": id.to_string()}))
            }
            None => success(json!({"items": response.items})),
        },
        Err(err) => error(err),
    }
}

pub(crate) async fn list_rate_limit_rules(app: Inject<AppState>, request: Request) -> Response {
    if let Some(response) = check_rate_limit(&app, &request).await {
        return response;
    }
    let session = match resolve_session(&app, &request).await {
        Ok(session) => session,
        Err(err) => return error(err),
    };
    let principal = match service::resolve_principal(&app, &session).await {
        Ok(principal) => principal,
        Err(err) => return error(err),
    };
    if let Err(err) = parse_body::<v1::ListRateLimitRulesRequest>(&request) {
        return error(err);
    }
    match service::quota::list_rules(&app, &principal, &session.token).await {
        Ok(response) => success(json!({
            "items": response.items.iter().map(rate_limit_rule_json).collect::<Vec<_>>(),
            "defaultRule": response.default_rule.as_ref().map(rate_limit_default_json),
        })),
        Err(err) => error(err),
    }
}

pub(crate) async fn get_rate_limit_rule(app: Inject<AppState>, request: Request) -> Response {
    if let Some(response) = check_rate_limit(&app, &request).await {
        return response;
    }
    let session = match resolve_session(&app, &request).await {
        Ok(session) => session,
        Err(err) => return error(err),
    };
    let principal = match service::resolve_principal(&app, &session).await {
        Ok(principal) => principal,
        Err(err) => return error(err),
    };
    let body: v1::GetRateLimitRuleRequest = match parse_body(&request) {
        Ok(body) => body,
        Err(err) => return error(err),
    };
    match service::quota::get_rule(&app, &principal, &session.token, &body).await {
        Ok(response) => success(rate_limit_rule_json(&response)),
        Err(err) => error(err),
    }
}

pub(crate) async fn set_rate_limit_rule(app: Inject<AppState>, request: Request) -> Response {
    if let Some(response) = check_rate_limit(&app, &request).await {
        return response;
    }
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
    let body: v1::SetRateLimitRuleRequest = match parse_body(&request) {
        Ok(body) => body,
        Err(err) => return error(err),
    };
    match service::quota::set_rule(&app, &principal, &session.token, &body).await {
        Ok(response) => success(rate_limit_rule_json(&response)),
        Err(err) => error(err),
    }
}

pub(crate) async fn set_default_rate_limit_rule(
    app: Inject<AppState>,
    request: Request,
) -> Response {
    if let Some(response) = check_rate_limit(&app, &request).await {
        return response;
    }
    let result = async {
        let session = resolve_session(&app, &request).await?;
        check_write_binding(&app, &request, &session)?;
        let principal = service::resolve_principal(&app, &session).await?;
        let body = parse_body(&request)?;
        service::quota::set_default_rule(&app, &principal, &session.token, &body).await
    }
    .await;
    match result {
        Ok(response) => success(rate_limit_default_json(&response)),
        Err(err) => error(err),
    }
}

fn rate_limit_default_json(item: &v1::RateLimitDefaultItem) -> Value {
    json!({
        "maxRequests": item.max_requests,
        "windowSeconds": item.window_seconds,
        "revision": item.revision.to_string(),
    })
}

fn rate_limit_rule_json(item: &v1::RateLimitRuleItem) -> Value {
    let mut value = json!({
        "endpoint": item.endpoint, "maxRequests": item.max_requests,
        "windowSeconds": item.window_seconds, "revision": item.revision.to_string(), "inherited": item.inherited,
    });
    if let (Some(user_id), Some(data)) = (&item.user_id, value.as_object_mut()) {
        data.insert("userId".to_owned(), json!(user_id));
    }
    value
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

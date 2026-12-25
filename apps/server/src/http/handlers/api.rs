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
    domain::{ApiError, BusinessCode, FieldError},
    http::errors,
    modules::quota::domain::Endpoint,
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
pub(crate) fn success(data: Value) -> Response {
    Json(json!({ "code": 200, "msg": "ok", "data": data })).into_response()
}

/// Builds an error envelope with the matching HTTP status and, for rate
/// limits, the `Retry-After` header.
#[allow(
    clippy::needless_pass_by_value,
    reason = "the error is read for status, headers, and the JSON envelope"
)]
pub(crate) fn error(err: ApiError) -> Response {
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
pub(crate) fn session_data(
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
pub(crate) fn parse_body<T: DeserializeOwned>(request: &Request) -> Result<T, ApiError> {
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
pub(crate) async fn check_rate_limit(app: &AppState, request: &Request) -> Option<Response> {
    let Some(endpoint) = Endpoint::from_json_path(request.path()) else {
        return Some(error(ApiError::new(BusinessCode::NotFound)));
    };
    crate::shared::guards::check_rate_limit(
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
pub(crate) async fn resolve_session(
    app: &AppState,
    request: &Request,
) -> Result<SessionRecord, ApiError> {
    let token = request.cookie(SESSION_COOKIE);
    crate::shared::guards::resolve_session(app, token.as_deref(), app.now()).await
}

pub(crate) fn check_write_binding(
    app: &AppState,
    request: &Request,
    session: &SessionRecord,
) -> Result<(), ApiError> {
    crate::shared::guards::check_write_binding(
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

pub(crate) async fn audited_write<
    Req: DeserializeOwned + crate::modules::audit::service::AuditedInput,
    Output,
>(
    app: &AppState,
    request: &Request,
    operation: crate::modules::audit::domain::SensitiveOperation,
    apply: impl AsyncFnOnce(
        &AppState,
        &service::Principal,
        &str,
        &Req,
        time::OffsetDateTime,
        Option<&crate::modules::audit::domain::AuditWrite>,
    ) -> Result<Output, ApiError>,
    render: impl FnOnce(Output) -> Value,
) -> Response {
    let id = audit_request_id(request);
    let Some(endpoint) = Endpoint::from_json_path(request.path()) else {
        return error(ApiError::new(BusinessCode::NotFound));
    };
    let session_token = request.cookie(SESSION_COOKIE);
    let metadata = crate::modules::audit::service::MutationMetadata {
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
    let response = match crate::modules::audit::service::execute(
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

pub(crate) async fn dispatch_integration(
    app: Inject<AppState>,
    request: Request,
    method: &str,
) -> Response {
    use crate::modules::audit::domain::SensitiveOperation;
    match SensitiveOperation::from_rpc(method) {
        Some(SensitiveOperation::SetStorageConfig) => {
            return audited_write(
                &app,
                &request,
                SensitiveOperation::SetStorageConfig,
                crate::modules::storage::service::set_storage_config,
                |response| json!(response),
            )
            .await;
        }
        Some(SensitiveOperation::SaveStorageTopology) => {
            return audited_write(
                &app,
                &request,
                SensitiveOperation::SaveStorageTopology,
                crate::modules::storage::topology::save,
                |response| json!(response),
            )
            .await;
        }
        Some(SensitiveOperation::SaveSmsScene) => {
            return audited_write(
                &app,
                &request,
                SensitiveOperation::SaveSmsScene,
                crate::modules::notification::service::sms_scene::save,
                |response| json!(response),
            )
            .await;
        }
        Some(SensitiveOperation::SetNotificationConfig) => {
            return audited_write(
                &app,
                &request,
                SensitiveOperation::SetNotificationConfig,
                crate::modules::notification::service::set_notification_config,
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
            ($operation:path, $input:ident, $write:literal $(, $family:ident)?) => {{
                if $write {
                    check_write_binding(&app, &request, &session)?;
                }
                let input: v1::$input = parse_body(&request)?;
                let response = $operation(&app, &principal, &session.token, &input
                    $(, crate::shared::integration::IntegrationFamily::$family)?).await?;
                serde_json::to_value(response).map_err(|_| ApiError::internal())
            }};
        }
        crate::http::channels::dispatch_integration!(method, invoke)
    }
    .await;
    match result {
        Ok(value) => success(value),
        Err(err) => error(err),
    }
}

// ── Helpers ────────────────────────────────────────────────────────────────

/// Converts an empty string to `None` for optional request fields.
pub(crate) fn empty_to_none(value: &str) -> Option<&str> {
    if value.is_empty() { None } else { Some(value) }
}

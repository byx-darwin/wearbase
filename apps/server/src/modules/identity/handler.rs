//! JSON handlers for identity.

use laravel::{
    http::{Request, Response},
    prelude::Inject,
};
use serde_json::{Value, json};

use crate::{
    domain::{ApiError, BusinessCode},
    http::handlers::api::{
        LOGIN_NONCE_COOKIE, TOTP_REPLACEMENT_NONCE_COOKIE, audited_write, auth_nonce_cookie,
        check_rate_limit, check_write_binding, csrf_cookie, csrf_removal_cookie, empty_to_none,
        error, login_nonce_cookie, parse_body, resolve_session, session_cookie, session_data,
        session_removal_cookie, success,
    },
    proto::admin::v1,
    service::{self, AppState},
};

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
    match super::service::start_login(&app, purpose, now).await {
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
    match super::service::complete_enterprise_login(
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
    match super::service::begin_totp_binding(&app, &body.challenge, now).await {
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
    match super::service::verify_totp(&app, &body.challenge, &body.code, now, request_id).await {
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
    use super::service::replacement;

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
            let view = super::profile_email::get(app, &session).await?;
            Ok(success(serde_json::to_value(view).unwrap_or(Value::Null)))
        }
        "ProfileService/SendEmailCode" => {
            check_write_binding(app, request, &session)?;
            let body = parse_body(request)?;
            let view = super::profile_email::send(app, &session, &body, app.now()).await?;
            Ok(success(serde_json::to_value(view).unwrap_or(Value::Null)))
        }
        _ => Err(ApiError::new(BusinessCode::NotFound)),
    }
}

pub(crate) async fn confirm_profile_email(app: Inject<AppState>, request: Request) -> Response {
    audited_write(
        &app,
        &request,
        crate::modules::audit::domain::SensitiveOperation::ConfirmProfileEmail,
        super::profile_email::confirm,
        |view| serde_json::to_value(view).unwrap_or(Value::Null),
    )
    .await
    .with_header("cache-control", "no-store")
}

pub(crate) async fn confirm_totp_replacement(app: Inject<AppState>, request: Request) -> Response {
    audited_write(
        &app,
        &request,
        crate::modules::audit::domain::SensitiveOperation::ConfirmTotpReplacement,
        super::service::replacement::confirm,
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
    if let Err(err) = super::service::logout(&app, &session.token).await {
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
    let view = match super::service::session_view_for(&app, &session).await {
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
    match super::access::apply_in_department(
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
    match super::access::get_application(&app, application_id, proof, principal.as_ref(), now).await
    {
        Ok(response) => success(serde_json::to_value(&response).unwrap_or(Value::Null)),
        Err(err) => error(err),
    }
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
    match super::access::list_applications(&app, &principal, &body).await {
        Ok(response) => success(json!({
            "items": response.items,
            "nextPageToken": response.next_page_token
        })),
        Err(err) => error(err),
    }
}

pub(crate) async fn review(app: Inject<AppState>, request: Request) -> Response {
    audited_write(
        &app,
        &request,
        crate::modules::audit::domain::SensitiveOperation::ReviewApplication,
        super::access::review_with_audit,
        |response| {
            json!({
                "status": status_name(response.status),
                "roleAssigned": response.role_assigned,
                "revision": response.revision.to_string(),
            })
        },
    )
    .await
}

/// The wire name of a raw `i32` application status.
fn status_name(status: i32) -> &'static str {
    v1::ApplicationStatus::try_from(status).map_or("APPLICATION_STATUS_UNSPECIFIED", |status| {
        status.as_str_name()
    })
}

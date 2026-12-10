//! HTTP transport for the protobuf (PB) wire path of the v0.1 backend.
//!
//! The browser uses the `ProtoJSON` transport in [`crate::api`]; this module
//! mounts the *same* guard + service pipeline over a serialized `wearbase.admin.v1`
//! body so the approved contract's PB path is callable from a real client. A
//! request carries the serialized request message; a success returns the
//! serialized response message (or a `google.rpc.Status` with a typed
//! `BusinessError` detail on failure). Protected session, CSRF, and login-nonce
//! metadata travel as the same `HttpOnly`/same-site cookies the JSON transport
//! uses, and the request id is the server-generated `X-Request-Id` assigned by
//! the kernel — never read from the client body or headers.

use laravel::{
    http::{Request, Response},
    prelude::Inject,
};
use prost::Message;

use crate::{
    api,
    pb_transport::{self, PbMetadata, PbOutcome},
    service::AppState,
};

/// Registers the PB admin routes (no `/api` prefix, no middleware group — the
/// dispatcher performs its own same-origin and CSRF checks).
pub fn register(routes: &mut laravel::routing::Router) {
    macro_rules! pb_route {
        ($path:literal, $method:literal) => {
            routes.post(
                $path,
                move |app: Inject<AppState>, request: Request| async move {
                    dispatch_pb(app, request, $method).await
                },
            );
        };
    }

    pb_route!("/pb/admin/v1/AuthService/StartLogin", "StartLogin");
    pb_route!(
        "/pb/admin/v1/AuthService/CompleteEnterpriseLogin",
        "CompleteEnterpriseLogin"
    );
    pb_route!("/pb/admin/v1/AccessService/Apply", "Apply");
    pb_route!(
        "/pb/admin/v1/AccessService/GetApplication",
        "GetApplication"
    );
    pb_route!("/pb/admin/v1/AccessService/Review", "Review");
    pb_route!(
        "/pb/admin/v1/AuthService/BeginTotpBinding",
        "BeginTotpBinding"
    );
    pb_route!("/pb/admin/v1/AuthService/VerifyTotp", "VerifyTotp");
    pb_route!("/pb/admin/v1/AuthService/Logout", "Logout");
    pb_route!("/pb/admin/v1/AuthService/GetSession", "GetSession");
    pb_route!("/pb/admin/v1/IamService/ListUsers", "ListUsers");
    pb_route!("/pb/admin/v1/IamService/ListRoles", "ListRoles");
    pb_route!("/pb/admin/v1/IamService/ListPermissions", "ListPermissions");
    pb_route!(
        "/pb/admin/v1/IamService/SetRolePermissions",
        "SetRolePermissions"
    );
    pb_route!("/pb/admin/v1/IamService/AssignRole", "AssignRole");
}

/// Dispatches one PB request through the shared guard and service pipeline and
/// shapes the wire response: the serialized message on success, the serialized
/// `google.rpc.Status` on failure, with the equivalent HTTP status and cookies.
async fn dispatch_pb(app: Inject<AppState>, request: Request, method: &'static str) -> Response {
    let now = app.now();
    // The request id is server-assigned (kernel); never trusted from the client.
    let request_id = request.id().unwrap_or_default().to_owned();
    let body = request
        .content()
        .map_or_else(Vec::new, |bytes| bytes.as_ref().to_vec());
    let metadata = PbMetadata {
        session_token: request.cookie(api::SESSION_COOKIE),
        csrf_token: request
            .header("x-csrf-token")
            .or_else(|| request.header("x-xsrf-token"))
            .map(str::to_owned),
        browser_nonce: request.cookie(api::LOGIN_NONCE_COOKIE),
        origin: request.header("origin").map(str::to_owned),
    };

    match pb_transport::dispatch(&app, method, &body, &metadata, now, &request_id).await {
        PbOutcome::Ok(ok) => {
            let mut response =
                Response::new(ok.message).with_header("content-type", "application/x-protobuf");
            if let Some(token) = ok.session_token {
                response =
                    response.with_cookie(api::session_cookie(&token, app.config.secure_cookies));
            }
            if let Some(csrf) = ok.csrf_token {
                response = response.with_cookie(api::csrf_cookie(&csrf));
            }
            if let Some(nonce) = ok.browser_nonce {
                response = response.with_cookie(api::login_nonce_cookie(&nonce));
            }
            if ok.clear_session {
                // Match the scope the cookies were issued with so the browser
                // actually deletes both the credential and the readable CSRF
                // token, rather than leaving them behind for the next request.
                response = response
                    .without_cookie(api::session_removal_cookie(app.config.secure_cookies))
                    .without_cookie(api::csrf_removal_cookie());
            }
            response
        }
        PbOutcome::Err(err) => {
            let mut response = Response::new(err.status.encode_to_vec())
                .with_status(err.http_status)
                .with_header("content-type", "application/x-protobuf");
            // The header and the typed detail are both derived from the one
            // rate-limit decision; an absent wait value omits both.
            if let Some(value) = retry_after_header(&err) {
                response = response.with_header("retry-after", value);
            }
            response
        }
    }
}

/// Renders the `Retry-After` value from the same decision that built the typed
/// detail. `None` means the header is omitted because the decision carried no
/// wait value.
fn retry_after_header(err: &pb_transport::PbError) -> Option<String> {
    err.retry_after_seconds.map(|seconds| seconds.to_string())
}

#[cfg(test)]
mod tests {
    // Test code may surface assertion failures directly.
    #![allow(clippy::expect_used, clippy::unwrap_used, reason = "test assertions")]

    use super::*;
    use crate::pb_transport::PbError;

    fn rate_limit_error(retry_after_seconds: Option<u64>) -> PbError {
        PbError {
            status: crate::proto::google::rpc::Status::default(),
            request_id: "req-1".to_owned(),
            http_status: http::StatusCode::TOO_MANY_REQUESTS,
            retry_after_seconds,
        }
    }

    #[test]
    fn test_should_render_retry_after_from_the_same_rate_limit_value() {
        assert_eq!(
            retry_after_header(&rate_limit_error(Some(60))),
            Some("60".to_owned())
        );
    }

    #[test]
    fn test_should_omit_retry_after_when_the_decision_has_no_wait_value() {
        assert_eq!(retry_after_header(&rate_limit_error(None)), None);
    }
}

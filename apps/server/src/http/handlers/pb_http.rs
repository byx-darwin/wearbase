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
use wearbase_server_support::protobuf::CONTENT_TYPE;

pub use crate::routes::pb::register;
use crate::{
    api, pb, pb_transport,
    pb_transport::{PbMetadata, PbOutcome},
    service::AppState,
};

/// Dispatches one PB request through the shared guard and service pipeline and
/// shapes the wire response: the serialized message on success, the serialized
/// `google.rpc.Status` on failure, with the equivalent HTTP status and cookies.
pub(crate) async fn dispatch_pb(
    app: Inject<AppState>,
    request: Request,
    method: &'static str,
) -> Response {
    let now = app.now();
    // The request id is server-assigned (kernel); never trusted from the client.
    let audited = crate::modules::audit::domain::SensitiveOperation::from_rpc(method).is_some();
    let request_id = if audited {
        api::audit_request_id(&request)
    } else {
        request.id().unwrap_or_default().to_owned()
    };
    let body = request
        .content()
        .map_or_else(Vec::new, |bytes| bytes.as_ref().to_vec());
    let replacement = crate::modules::quota::domain::is_totp_replacement(method);
    let nonce_cookie = if replacement {
        api::TOTP_REPLACEMENT_NONCE_COOKIE
    } else {
        api::LOGIN_NONCE_COOKIE
    };
    let metadata = PbMetadata {
        session_token: request.cookie(api::SESSION_COOKIE),
        csrf_token: request
            .header("x-csrf-token")
            .or_else(|| request.header("x-xsrf-token"))
            .map(str::to_owned),
        browser_nonce: request.cookie(nonce_cookie),
        origin: request.header("origin").map(str::to_owned),
        fetch_site: request.header("sec-fetch-site").map(str::to_owned),
    };

    let response = match pb_transport::dispatch(&app, method, &body, &metadata, now, &request_id)
        .await
    {
        PbOutcome::Ok(ok) => {
            let mut response = Response::new(ok.message).with_header("content-type", CONTENT_TYPE);
            if let Some(token) = ok.session_token {
                response =
                    response.with_cookie(api::session_cookie(&token, app.config.secure_cookies));
            }
            if let Some(csrf) = ok.csrf_token {
                response = response.with_cookie(api::csrf_cookie(&csrf));
            }
            if let Some(nonce) = ok.browser_nonce {
                response = response.with_cookie(api::auth_nonce_cookie(
                    nonce_cookie,
                    &nonce,
                    app.config.secure_cookies,
                ));
            }
            if method == "AuthService/VerifyTotpReplacementIdentity" {
                response = response.without_cookie(api::auth_nonce_cookie(
                    nonce_cookie,
                    "",
                    app.config.secure_cookies,
                ));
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
            let retry_after = retry_after_header(&err);
            let mut response = Response::new(pb::encode_status(err.status))
                .with_status(err.http_status)
                .with_header("content-type", CONTENT_TYPE);
            // The header and the typed detail are both derived from the one
            // rate-limit decision; an absent wait value omits both.
            if let Some(value) = retry_after {
                response = response.with_header("retry-after", value);
            }
            crate::http::errors::mark_encoded(&mut response);
            response
        }
    };
    let response = if replacement
        || method.starts_with("ProfileService/")
        || method.starts_with("ObservabilityService/")
        || matches!(
            method,
            "AuditService/ListIncidents"
                | "AuditService/GetIncident"
                | "AuditService/ReviewIncident"
        ) {
        response.with_header("cache-control", "no-store")
    } else {
        response
    };
    if audited {
        response.with_header("x-request-id", request_id)
    } else {
        response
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

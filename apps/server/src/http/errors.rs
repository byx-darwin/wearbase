//! Protocol-aware Laravel error handling adapted from rust-lib-template 57b3857.

use std::time::Duration;

use axum::{
    Router,
    body::{Body, to_bytes},
    extract::Request,
    middleware::{Next as AxumNext, from_fn},
    response::Response,
};
use laravel::http::{
    HeaderMap, HeaderValue, IntoResponse, Json, Method, Middleware, Next, RequestId, StatusCode,
    header,
};
use serde::Serialize;
use wearbase_server_support::protobuf::CONTENT_TYPE as PROTOBUF;

use crate::{
    domain::{ApiError, BusinessCode, FieldError},
    pb,
};

const REQUEST_ID: &str = "x-request-id";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Protocol {
    Json,
    Protobuf,
}

impl Protocol {
    fn for_path(path: &str) -> Option<Self> {
        if path == "/api" || path.starts_with("/api/") {
            Some(Self::Json)
        } else if path == "/pb" || path.starts_with("/pb/") {
            Some(Self::Protobuf)
        } else {
            None
        }
    }
}

#[derive(Debug, Clone)]
struct ApiRequest {
    protocol: Protocol,
    id: HeaderValue,
    head: bool,
}

impl ApiRequest {
    fn from_laravel(request: &laravel::http::Request) -> Option<Self> {
        if let Some(request) = request.extension::<Self>() {
            return Some(request.clone());
        }
        let protocol = Protocol::for_path(request.path())?;
        let id = if request.header(REQUEST_ID).is_none() {
            request.id().and_then(|id| HeaderValue::from_str(id).ok())
        } else {
            None
        };
        Some(Self {
            protocol,
            id: id.or_else(new_request_id)?,
            head: request.method() == Method::HEAD,
        })
    }

    fn render(&self, mut response: Response) -> Response {
        response.headers_mut().insert(REQUEST_ID, self.id.clone());
        if !needs_encoding(&response) {
            return response;
        }

        let status = response.status();
        let (error, rpc_code) = framework_error(status, response.headers());
        let (content_type, body) = match self.protocol {
            Protocol::Json => (
                "application/json",
                if self.head {
                    Body::empty()
                } else {
                    json(&error).into_response().into_http().into_body()
                },
            ),
            Protocol::Protobuf => (
                PROTOBUF,
                if self.head {
                    Body::empty()
                } else {
                    let mut status = pb::status_for(&error);
                    status.code = rpc_code;
                    Body::from(pb::encode_status(status))
                },
            ),
        };
        *response.body_mut() = body;
        let headers = response.headers_mut();
        for name in [
            header::CONTENT_LENGTH,
            header::CONTENT_ENCODING,
            header::ETAG,
            header::LAST_MODIFIED,
        ] {
            headers.remove(name);
        }
        if status != StatusCode::RANGE_NOT_SATISFIABLE {
            headers.remove(header::CONTENT_RANGE);
        }
        headers.insert(header::CONTENT_TYPE, HeaderValue::from_static(content_type));
        headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
        response.extensions_mut().insert(EncodedError);
        response
    }
}

#[derive(Debug, Clone, Copy)]
struct EncodedError;

fn needs_encoding(response: &Response) -> bool {
    (response.status().is_client_error() || response.status().is_server_error())
        && response.extensions().get::<EncodedError>().is_none()
}

/// Marks a business error whose body already implements the public contract.
pub(crate) fn mark_encoded(response: &mut laravel::http::Response) {
    response.extensions_mut().insert(EncodedError);
}

#[derive(Debug, Serialize)]
pub(crate) struct JsonError<'a> {
    code: i32,
    msg: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    data: Option<&'a serde_json::Value>,
}

/// Produces the same error envelope for application and framework errors.
pub(crate) fn json(error: &ApiError) -> Json<JsonError<'_>> {
    Json(JsonError {
        code: error.business_code(),
        msg: error.msg(),
        data: error.data(),
    })
}

fn framework_error(status: StatusCode, headers: &HeaderMap) -> (ApiError, i32) {
    let invalid = |reason| {
        ApiError::invalid_field(vec![FieldError {
            field: "body",
            reason,
        }])
    };
    let (code, rpc) = match status {
        StatusCode::UNAUTHORIZED => (BusinessCode::Unauthenticated, 16),
        StatusCode::FORBIDDEN => (BusinessCode::PermissionDenied, 7),
        StatusCode::NOT_FOUND => (BusinessCode::NotFound, 5),
        StatusCode::METHOD_NOT_ALLOWED => (BusinessCode::NotFound, 12),
        StatusCode::PAYLOAD_TOO_LARGE => return (invalid("too_large"), 8),
        StatusCode::UNSUPPORTED_MEDIA_TYPE => return (invalid("unsupported_media_type"), 3),
        StatusCode::TOO_MANY_REQUESTS => {
            let seconds = headers
                .get(header::RETRY_AFTER)
                .and_then(|value| value.to_str().ok())
                .and_then(|value| value.parse::<u64>().ok());
            return (ApiError::rate_limited(seconds), 8);
        }
        StatusCode::BAD_GATEWAY | StatusCode::SERVICE_UNAVAILABLE => {
            (BusinessCode::ServiceUnavailable, 14)
        }
        StatusCode::GATEWAY_TIMEOUT => (BusinessCode::ServiceUnavailable, 4),
        status if status.is_client_error() => return (invalid("invalid"), 3),
        _ => (BusinessCode::InternalError, 13),
    };
    (ApiError::new(code), rpc)
}

/// Normalizes Laravel error responses while the source status is available.
pub(crate) fn capture(
    response: laravel::http::Response,
    source: &laravel::Error,
    request: &laravel::http::Request,
) -> laravel::http::Response {
    let Some(api) = ApiRequest::from_laravel(request) else {
        return response;
    };
    let mut response = response.into_http();
    let source_status = source.status();
    if response.status().is_redirection()
        && (source_status == StatusCode::UNPROCESSABLE_ENTITY
            || (source_status == StatusCode::UNAUTHORIZED
                && response
                    .headers()
                    .get_all(header::WWW_AUTHENTICATE)
                    .iter()
                    .any(|value| {
                        value
                            .to_str()
                            .is_ok_and(|challenge| !challenge.trim().is_empty())
                    })))
    {
        *response.status_mut() = source_status;
        response.headers_mut().remove(header::LOCATION);
    }
    laravel::http::Response::from_http(api.render(response))
}

/// Normalizes responses before Laravel finalizes request logs.
#[derive(Debug)]
pub(crate) struct RenderApiErrors;

impl Middleware for RenderApiErrors {
    async fn handle(
        &self,
        mut request: laravel::http::Request,
        next: Next,
    ) -> laravel::Result<laravel::http::Response> {
        let api = ApiRequest::from_laravel(&request);
        if let Some(api) = &api {
            request.extensions_mut().insert(api.clone());
        }
        let response = next.run(request).await;
        Ok(if let Some(api) = api {
            laravel::http::Response::from_http(api.render(response.into_http()))
        } else {
            response
        })
    }
}

/// Installs a server-owned ID before the Laravel kernel receives the request.
pub(crate) fn wrap(router: Router) -> Router {
    router.layer(from_fn(use_server_request_id))
}

/// Reads the ID allocated at the listening boundary, including for audit records.
pub(crate) fn server_request_id(request: &laravel::http::Request) -> Option<&str> {
    request.extension::<ApiRequest>()?.id.to_str().ok()
}

async fn use_server_request_id(mut request: Request, next: AxumNext) -> Response {
    let Some(protocol) = Protocol::for_path(request.uri().path()) else {
        return next.run(request).await;
    };
    let Some(id) = new_request_id() else {
        return next.run(request).await;
    };
    let api = ApiRequest {
        protocol,
        id,
        head: request.method() == Method::HEAD,
    };
    request.headers_mut().insert(REQUEST_ID, api.id.clone());
    request.extensions_mut().insert(api.clone());
    let mut response = if let Some(signals) = request
        .extensions()
        .get::<crate::integrations::traceway::signals::Signals>()
        .cloned()
    {
        signals.observe(request, next, &api.id).await
    } else {
        next.run(request).await
    };
    if needs_encoding(&response) {
        // An outer framework guard can respond before the Laravel middleware runs.
        let old_body = std::mem::replace(response.body_mut(), Body::empty());
        let _ =
            tokio::time::timeout(Duration::from_millis(50), to_bytes(old_body, 16 * 1024)).await;
    }
    api.render(response)
}

fn new_request_id() -> Option<HeaderValue> {
    HeaderValue::from_str(RequestId::of(&HeaderMap::new()).as_str()).ok()
}

//! PB wire-level mapping for the v0.1 backend.
//!
//! The v0.1 product ships the HTTP/JSON transport; the protobuf IDL is the
//! shared source of truth for both transports. This module builds the exact
//! `google.rpc.Status` bytes a PB transport would return for every business
//! error — the `google.rpc.Code`, the stable `msg`, and a typed
//! `wearbase.admin.v1.BusinessError` in `details` carrying the same structured
//! information as the HTTP `data` member (field violations, confirmation
//! diffs, retry windows) — plus the `x-request-id` metadata entry, so the HTTP
//! and PB machine-readable reasons and details are proven identical without
//! running a gRPC server in this slice.

use prost::Message;
use prost_types::Any;
use wearbase_server_support::protobuf;

use crate::{
    domain::{ApiError, BusinessCode},
    proto::{
        admin::v1::{
            BusinessError, ConfirmationDetail, DiffDetail, FieldViolation, RateLimitDetail,
        },
        google::rpc::Status,
    },
};

/// The `google.protobuf.Any` type URL for the `WearBase` business-error detail.
const BUSINESS_ERROR_TYPE_URL: &str = "type.googleapis.com/wearbase.admin.v1.BusinessError";

/// The gRPC metadata key carrying the request id, mirroring the HTTP
/// `X-Request-Id` header.
const REQUEST_ID_METADATA_KEY: &str = "x-request-id";

/// Builds the `google.rpc.Status` for an application error. The fixed numeric
/// business code and stable `msg` are duplicated into a typed `BusinessError`
/// detail, and any structured `data` payload is mapped onto the matching typed
/// sub-message so a PB client consumes exactly the information the HTTP
/// envelope returns in `data`.
#[must_use]
pub fn status_for(error: &ApiError) -> Status {
    let data = error.data();
    let detail = BusinessError {
        code: error.business_code(),
        msg: error.msg().to_owned(),
        fields: field_violations(data),
        confirmation: confirmation_detail(error.code(), data),
        rate_limit: rate_limit_detail(error.code(), error),
        integration_record_id: data
            .and_then(|value| value.get("integrationRecordId"))
            .and_then(serde_json::Value::as_str)
            .map(str::to_owned),
    };
    Status {
        code: error.code().rpc_code(),
        message: error.msg().to_owned(),
        details: vec![Any {
            type_url: BUSINESS_ERROR_TYPE_URL.to_owned(),
            value: detail.encode_to_vec(),
        }],
    }
}

/// Encodes the mapped `google.rpc.Status` with the original order of its details.
pub(crate) fn encode_status(status: Status) -> Vec<u8> {
    protobuf::encode_status(status.code, status.message, status.details)
}

/// The PB metadata entry that carries the request id, equivalent to the HTTP
/// `X-Request-Id` response header.
#[must_use]
pub fn request_id_metadata(request_id: &str) -> (String, Vec<u8>) {
    (
        REQUEST_ID_METADATA_KEY.to_owned(),
        request_id.as_bytes().to_vec(),
    )
}

/// Maps the HTTP `data.fields` array onto typed [`FieldViolation`]s.
fn field_violations(data: Option<&serde_json::Value>) -> Vec<FieldViolation> {
    data.and_then(|data| data.get("fields"))
        .and_then(serde_json::Value::as_array)
        .map_or_else(Vec::new, |fields| {
            fields
                .iter()
                .filter_map(|field| {
                    Some(FieldViolation {
                        field: field.get("field")?.as_str()?.to_owned(),
                        reason: field.get("reason")?.as_str()?.to_owned(),
                    })
                })
                .collect()
        })
}

/// Maps the HTTP `data.confirmationToken`/`expiresAt`/`diff` onto a typed
/// [`ConfirmationDetail`].
fn confirmation_detail(
    code: BusinessCode,
    data: Option<&serde_json::Value>,
) -> Option<ConfirmationDetail> {
    if code != BusinessCode::ConfirmationRequired {
        return None;
    }
    let data = data?;
    let diff = data.get("diff")?;
    Some(ConfirmationDetail {
        confirmation_token: data.get("confirmationToken")?.as_str()?.to_owned(),
        expires_at: data.get("expiresAt")?.as_str()?.to_owned(),
        diff: Some(DiffDetail {
            target: diff.get("target")?.as_str()?.to_owned(),
            before: json_string(diff.get("before")?),
            after: json_string(diff.get("after")?),
        }),
    })
}

/// Maps the HTTP `data.retryAfterSeconds` onto a typed [`RateLimitDetail`].
fn rate_limit_detail(code: BusinessCode, error: &ApiError) -> Option<RateLimitDetail> {
    if code != BusinessCode::RateLimited {
        return None;
    }
    let retry_after_seconds = error
        .retry_after_seconds()
        .and_then(|seconds| i64::try_from(seconds).ok());
    let scope = error
        .data()
        .and_then(|data| data.get("scope"))
        .and_then(serde_json::Value::as_str)
        .map(str::to_owned);
    if retry_after_seconds.is_some() || scope.is_some() {
        Some(RateLimitDetail {
            retry_after_seconds,
            scope,
        })
    } else {
        None
    }
}

/// Serializes a JSON value to its compact `ProtoJSON` object string.
fn json_string(value: &serde_json::Value) -> String {
    serde_json::to_string(value).unwrap_or_else(|_| "{}".to_owned())
}

#[cfg(test)]
mod tests {
    // Test code may surface assertion failures directly.
    #![allow(clippy::expect_used, clippy::unwrap_used, reason = "test assertions")]

    use super::*;
    use crate::domain::{ConfirmationDiff, FieldError};

    #[test]
    fn test_should_map_error_to_google_rpc_status_with_detail() {
        for code in [
            BusinessCode::Unauthenticated,
            BusinessCode::PermissionDenied,
            BusinessCode::RateLimited,
            BusinessCode::ConfirmationRequired,
            BusinessCode::ServiceUnavailable,
        ] {
            let error = ApiError::new(code);
            let status = Status::decode(encode_status(status_for(&error)).as_slice())
                .expect("decode the status encoded for HTTP");

            // google.rpc.Code matches the contract's PB status column.
            assert_eq!(status.code, code.rpc_code());
            // The stable msg is carried in both the status message and detail.
            assert_eq!(status.message, code.msg());
            assert_eq!(status.details.len(), 1);

            let detail = status.details.first().expect("one detail").clone();
            assert_eq!(detail.type_url, BUSINESS_ERROR_TYPE_URL);
            let business = BusinessError::decode(detail.value.as_slice()).expect("decode detail");
            assert_eq!(business.code, code.code());
            assert_eq!(business.msg, code.msg());
        }
    }

    #[test]
    fn test_should_map_confirmation_detail_matching_http_data() {
        let error = ApiError::confirmation(
            "confirm-1",
            "2030-01-01T00:02:00Z",
            ConfirmationDiff {
                target: "viewer".to_owned(),
                before: serde_json::json!({ "permissions": ["user:read"] }),
                after: serde_json::json!({ "permissions": [] }),
            },
        );
        let status = status_for(&error);
        let business =
            BusinessError::decode(status.details.first().expect("detail").value.as_slice())
                .expect("decode");

        let confirmation = business.confirmation.expect("confirmation detail");
        assert_eq!(confirmation.confirmation_token, "confirm-1");
        assert_eq!(confirmation.expires_at, "2030-01-01T00:02:00Z");
        let diff = confirmation.diff.expect("diff");
        assert_eq!(diff.target, "viewer");
        assert_eq!(diff.before, r#"{"permissions":["user:read"]}"#);
        assert_eq!(diff.after, r#"{"permissions":[]}"#);
    }

    #[test]
    fn test_should_map_rate_limit_detail_matching_http_data() {
        let error = ApiError::rate_limited(Some(5));
        let status = status_for(&error);
        let business =
            BusinessError::decode(status.details.first().expect("detail").value.as_slice())
                .expect("decode");
        let rate_limit = business.rate_limit.expect("rate-limit detail");
        assert_eq!(rate_limit.retry_after_seconds, Some(5));

        // A limit with no wait information carries no retry window.
        let no_wait = ApiError::rate_limited(None);
        let business = BusinessError::decode(
            status_for(&no_wait)
                .details
                .first()
                .expect("detail")
                .value
                .as_slice(),
        )
        .expect("decode");
        assert!(business.rate_limit.is_none());
    }

    #[test]
    fn test_should_map_field_violations_matching_http_data() {
        let error = ApiError::invalid_field(vec![FieldError {
            field: "displayName",
            reason: "required",
        }]);
        let status = status_for(&error);
        let business =
            BusinessError::decode(status.details.first().expect("detail").value.as_slice())
                .expect("decode");
        let fields = business.fields;
        assert_eq!(fields.len(), 1);
        let field = fields.first().expect("one field");
        assert_eq!(field.field, "displayName");
        assert_eq!(field.reason, "required");
    }

    #[test]
    fn test_should_map_request_id_metadata() {
        let (key, value) = request_id_metadata("req-1");
        assert_eq!(key, "x-request-id");
        assert_eq!(value, b"req-1");
    }
}

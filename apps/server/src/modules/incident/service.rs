//! Admin-side access to persistent diagnosis and patch review records.

use time::OffsetDateTime;

use crate::{
    domain::{ApiError, BusinessCode, Permission, invalid},
    modules::{audit::domain::AuditWrite, iam::security::write_auth},
    proto::admin::v1,
    service::{AppState, Principal},
    sql_store::SqlStore,
    store::Store,
};

const READ: &[Permission] = &[Permission::AuditRead];
const REVIEW: &[Permission] = &[Permission::AuditRead, Permission::RolePermissionWrite];

fn authorized_store<'a>(
    state: &'a AppState,
    principal: &Principal,
    required: &[Permission],
) -> Result<&'a SqlStore, ApiError> {
    if !required.iter().all(|permission| principal.can(*permission)) {
        return Err(ApiError::new(BusinessCode::PermissionDenied));
    }
    match &state.store {
        Store::Sql(store) => Ok(store),
        Store::Memory(_) => Err(ApiError::new(BusinessCode::ServiceUnavailable)),
    }
}

fn valid_hex(value: &str, length: usize) -> bool {
    value.len() == length
        && value
            .bytes()
            .all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase())
}

pub(crate) async fn list(
    state: &AppState,
    principal: &Principal,
    token: &str,
    query: &v1::ListIncidentsRequest,
) -> Result<v1::ListIncidentsResponse, ApiError> {
    let store = authorized_store(state, principal, READ)?;
    if query.request_id.as_deref().is_some_and(|id| {
        id.is_empty()
            || id.len() > 128
            || !id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.'))
    }) {
        return Err(invalid("requestId", "invalid"));
    }
    if query
        .before_id
        .as_ref()
        .is_some_and(|id| !valid_hex(id, 32))
    {
        return Err(invalid("beforeId", "invalid"));
    }
    if query.status.as_deref().is_some_and(|status| {
        !matches!(
            status,
            "pending"
                | "diagnosing"
                | "diagnosed"
                | "awaiting_review"
                | "approved"
                | "validating"
                | "prepared"
                | "rejected"
                | "failed"
        )
    }) {
        return Err(invalid("status", "invalid"));
    }
    store
        .list_incidents(
            query,
            &write_auth(principal, token, READ),
            state.clock.as_ref(),
        )
        .await
}

pub(crate) async fn get(
    state: &AppState,
    principal: &Principal,
    token: &str,
    query: &v1::GetIncidentRequest,
) -> Result<v1::IncidentDetail, ApiError> {
    let store = authorized_store(state, principal, READ)?;
    if !valid_hex(&query.id, 32) {
        return Err(invalid("id", "invalid"));
    }
    store
        .incident_detail(
            &query.id,
            &write_auth(principal, token, READ),
            state.clock.as_ref(),
        )
        .await
}

pub(crate) async fn review(
    state: &AppState,
    principal: &Principal,
    token: &str,
    request: &v1::ReviewIncidentRequest,
    _now: OffsetDateTime,
    audit: Option<&AuditWrite>,
) -> Result<v1::IncidentSummary, ApiError> {
    let store = authorized_store(state, principal, REVIEW)?;
    if !valid_hex(&request.id, 32) {
        return Err(invalid("id", "invalid"));
    }
    if request.expected_revision <= 0 {
        return Err(invalid("expectedRevision", "invalid"));
    }
    if !valid_hex(&request.patch_sha256, 64) {
        return Err(invalid("patchSha256", "invalid"));
    }
    let status = match request.decision.as_str() {
        "approve" => "approved",
        "reject" => "rejected",
        _ => return Err(invalid("decision", "invalid")),
    };
    if request
        .review_note
        .as_ref()
        .is_some_and(|note| note.chars().count() > 256 || note.chars().any(char::is_control))
    {
        return Err(invalid("reviewNote", "invalid"));
    }
    store
        .review_incident(
            request,
            status,
            &write_auth(principal, token, REVIEW),
            state.clock.as_ref(),
            audit.ok_or_else(ApiError::internal)?,
        )
        .await
}

//! Shared guards for the JSON and Protobuf admin transports.

use subtle::ConstantTimeEq;
use time::OffsetDateTime;

use crate::{
    domain::{ApiError, BusinessCode},
    modules::quota::domain::Endpoint,
    service::AppState,
    store::{SessionLookup, SessionRecord},
};

pub(crate) async fn check_rate_limit(
    state: &AppState,
    endpoint: Endpoint,
    session_token: Option<&str>,
    fetch_site: Option<&str>,
    now: OffsetDateTime,
) -> Result<(), ApiError> {
    // A cross-origin browser can attach a cookie without the user's intent.
    // Count the interface request, then refuse it before it can spend the user's quota.
    if session_token.is_some() && matches!(fetch_site, Some("cross-site" | "same-site")) {
        crate::modules::quota::service::check(state, endpoint, None, now).await?;
        return Err(ApiError::new(BusinessCode::PermissionDenied));
    }
    crate::modules::quota::service::check(state, endpoint, session_token, now).await
}

pub(crate) async fn resolve_session(
    state: &AppState,
    token: Option<&str>,
    now: OffsetDateTime,
) -> Result<SessionRecord, ApiError> {
    let token = token.ok_or_else(|| ApiError::new(BusinessCode::Unauthenticated))?;
    match state.store.lookup_session(token, now).await? {
        SessionLookup::Active(session) => Ok(session),
        SessionLookup::Expired => Err(ApiError::new(BusinessCode::SessionExpired)),
        SessionLookup::Missing => Err(ApiError::new(BusinessCode::Unauthenticated)),
    }
}

pub(crate) fn check_write_binding(
    state: &AppState,
    origin: Option<&str>,
    csrf_token: Option<&str>,
    session: &SessionRecord,
) -> Result<(), ApiError> {
    let same_origin = state
        .config
        .public_origin
        .as_deref()
        .is_some_and(|expected| origin == Some(expected));
    let bound_csrf = csrf_token
        .is_some_and(|csrf| bool::from(csrf.as_bytes().ct_eq(session.csrf_token.as_bytes())));
    if !same_origin || !bound_csrf {
        return Err(ApiError::new(BusinessCode::Unauthenticated));
    }
    Ok(())
}

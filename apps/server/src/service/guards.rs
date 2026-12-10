//! Shared guards for the JSON and Protobuf admin transports.

use subtle::ConstantTimeEq;
use time::OffsetDateTime;

use super::AppState;
use crate::{
    domain::{ApiError, BusinessCode},
    store::{SessionLookup, SessionRecord},
};

pub(crate) async fn check_rate_limit(
    state: &AppState,
    now: OffsetDateTime,
) -> Result<(), ApiError> {
    let decision = state
        .ratelimiter
        .check(&state.config.rate_limit_namespace, now)
        .await?;
    if decision.allowed {
        Ok(())
    } else {
        Err(ApiError::rate_limited(decision.retry_after_seconds))
    }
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

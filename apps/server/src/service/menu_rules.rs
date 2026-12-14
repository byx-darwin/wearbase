//! Read and edit the presentation of built-in admin navigation entries.

use time::OffsetDateTime;

use super::{AppState, Principal, security::write_auth};
use crate::{
    domain::{ApiError, BusinessCode, FieldError, Permission, audit::AuditWrite},
    proto::admin::v1,
};

const PATHS: &str = include_str!("../../../../proto/admin-navigation-paths.txt");
const MANAGE: &[Permission] = &[Permission::RolePermissionWrite];

fn registered(path: &str) -> bool {
    PATHS.lines().any(|entry| entry == path)
}

pub(crate) async fn list(state: &AppState) -> Result<v1::ListMenuRulesResponse, ApiError> {
    let mut items = state.store.menu_rules().await?;
    items.retain(|item| registered(&item.path));
    items.sort_unstable_by(|first, second| first.path.cmp(&second.path));
    Ok(v1::ListMenuRulesResponse { items })
}

pub(crate) async fn save(
    state: &AppState,
    principal: &Principal,
    token: &str,
    request: &v1::SaveMenuRuleRequest,
    now: OffsetDateTime,
    audit: Option<&AuditWrite>,
) -> Result<v1::MenuRuleItem, ApiError> {
    if !principal.can(Permission::RolePermissionWrite) {
        return Err(ApiError::new(BusinessCode::PermissionDenied));
    }
    let expected = validate(request)?;
    let auth = write_auth(principal, token, MANAGE);
    state
        .store
        .save_menu_rule(request, expected, &auth, now, audit)
        .await
}

fn validate(request: &v1::SaveMenuRuleRequest) -> Result<i64, ApiError> {
    if request.path.len() > 128 || !registered(&request.path) {
        return Err(invalid("path", "unknown_menu"));
    }
    if request.path == "/admin/rules" && request.hidden == Some(true) {
        return Err(invalid("hidden", "protected_menu"));
    }
    if request.title.as_deref().is_some_and(|title| {
        title.is_empty()
            || title.len() > 120
            || title.trim() != title
            || title.chars().any(char::is_control)
    }) {
        return Err(invalid("title", "invalid"));
    }
    if request
        .sort_order
        .is_some_and(|order| !(0..=10000).contains(&order))
    {
        return Err(invalid("sortOrder", "out_of_range"));
    }
    request
        .expected_revision
        .filter(|revision| *revision >= 0)
        .ok_or_else(|| invalid("expectedRevision", "invalid"))
}

fn invalid(field: &'static str, reason: &'static str) -> ApiError {
    ApiError::invalid_field(vec![FieldError { field, reason }])
}

pub(crate) fn update(
    request: &v1::SaveMenuRuleRequest,
    previous: i64,
    expected: i64,
) -> Result<v1::MenuRuleItem, ApiError> {
    if previous != expected {
        return Err(ApiError::new(BusinessCode::RevisionConflict));
    }
    let revision = previous.checked_add(1).ok_or_else(ApiError::internal)?;
    Ok(v1::MenuRuleItem {
        path: request.path.clone(),
        title: request.title.clone(),
        sort_order: request.sort_order,
        hidden: request.hidden,
        revision,
    })
}

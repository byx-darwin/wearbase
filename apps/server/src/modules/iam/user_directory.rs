//! Administrative user updates that preserve enterprise identity and role assignments.

use time::OffsetDateTime;

use crate::{
    domain::{ApiError, BusinessCode, Permission, invalid},
    modules::{audit::domain::AuditWrite, iam::service as iam},
    proto::admin::v1::{UpdateUserRequest, UserItem},
    service::{AppState, Principal},
    store::{UserRecord, WriteAuth},
};

pub(crate) async fn update(
    state: &AppState,
    principal: &Principal,
    session_token: &str,
    request: &UpdateUserRequest,
    now: OffsetDateTime,
    audit: Option<&AuditWrite>,
) -> Result<UserItem, ApiError> {
    if !principal.can(Permission::UserRead) || !principal.can(Permission::UserManage) {
        return Err(ApiError::new(BusinessCode::PermissionDenied));
    }
    if !iam::valid_user_id(&request.user_id) {
        return Err(invalid("userId", "invalid"));
    }
    let name = request.display_name.trim();
    if name.is_empty() || name.len() > 80 || name.chars().any(char::is_control) {
        return Err(invalid("displayName", "invalid"));
    }
    if request.clear_department && request.department_id.is_some()
        || request
            .department_id
            .as_deref()
            .is_some_and(|id| !crate::modules::organization::domain::valid_id(id))
    {
        return Err(invalid("departmentId", "invalid"));
    }
    if request
        .status
        .as_deref()
        .is_some_and(|status| !matches!(status, "ACTIVE" | "DISABLED"))
    {
        return Err(invalid("status", "invalid"));
    }
    if request.status.as_deref() == Some("DISABLED") && request.user_id == principal.user_id {
        return Err(ApiError::new(BusinessCode::PermissionDenied));
    }
    let auth = WriteAuth {
        session_token,
        operator_user_id: &principal.user_id,
        required: &[Permission::UserRead, Permission::UserManage],
    };
    Ok(iam::user_item(
        state.store.update_user(request, &auth, now, audit).await?,
    ))
}

pub(crate) fn prepare(
    current: UserRecord,
    request: &UpdateUserRequest,
    grantable_status_change: bool,
) -> Result<UserRecord, ApiError> {
    if current.revision != request.expected_revision {
        return Err(ApiError::new(BusinessCode::RevisionConflict));
    }
    if request
        .status
        .as_ref()
        .is_some_and(|status| *status != current.status)
        && !grantable_status_change
    {
        return Err(ApiError::new(BusinessCode::PermissionDenied));
    }
    let department_id = if request.clear_department {
        None
    } else {
        request.department_id.clone().or(current.department_id)
    };
    Ok(UserRecord {
        display_name: request.display_name.trim().to_owned(),
        status: request.status.clone().unwrap_or(current.status),
        department_id,
        revision: current
            .revision
            .checked_add(1)
            .ok_or_else(ApiError::internal)?,
        ..current
    })
}

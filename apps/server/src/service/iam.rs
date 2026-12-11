//! IAM service: users, roles, permissions, and sensitive writes.

use time::OffsetDateTime;

use crate::{
    domain::{
        ApiError, BusinessCode, FieldError, Permission,
        audit::AuditWrite,
        quota::ENDPOINTS,
        step_up::{RoleAssignment, RolePermissionsChange},
    },
    proto::admin::v1,
    service::{AppState, Principal},
    store::{ConfirmationConsume, SensitiveWrite, WriteAuth},
};

/// Lists users for a principal with `user:read`.
///
/// # Errors
///
/// Returns `permission_denied` or `invalid_field`.
pub async fn list_users(
    state: &AppState,
    principal: &Principal,
    page_size: i32,
    page_token: &str,
) -> Result<v1::ListUsersResponse, ApiError> {
    if !principal.can(Permission::UserRead) {
        return Err(ApiError::new(BusinessCode::PermissionDenied));
    }
    let (size, offset) = crate::service::page_params(page_size, page_token)?;
    let page = state.store.list_users(size, offset).await?;
    Ok(v1::ListUsersResponse {
        items: page.users.into_iter().map(user_item).collect(),
        next_page_token: page.next_token,
    })
}

/// Lists roles for a principal with `role:read`.
///
/// # Errors
///
/// Returns `permission_denied` or `invalid_field`.
pub async fn list_roles(
    state: &AppState,
    principal: &Principal,
    page_size: i32,
    page_token: &str,
) -> Result<v1::ListRolesResponse, ApiError> {
    if !principal.can(Permission::RoleRead) {
        return Err(ApiError::new(BusinessCode::PermissionDenied));
    }
    let (size, offset) = crate::service::page_params(page_size, page_token)?;
    let page = state.store.list_roles(size, offset).await?;
    let can_manage_scope = principal.can(Permission::RolePermissionWrite)
        && state
            .store
            .user(&principal.user_id)
            .await?
            .is_some_and(|user| user.role_ids.iter().any(|id| id == "admin"));
    Ok(v1::ListRolesResponse {
        items: page
            .roles
            .into_iter()
            .map(|role| role_item(role, can_manage_scope))
            .collect(),
        next_page_token: page.next_token,
    })
}

/// Lists the permission dictionary for a principal with `permission:read`.
///
/// # Errors
///
/// Returns `permission_denied` or `invalid_field`.
pub fn list_permissions(
    principal: &Principal,
    page_size: i32,
    page_token: &str,
) -> Result<v1::ListPermissionsResponse, ApiError> {
    if !principal.can(Permission::PermissionRead) {
        return Err(ApiError::new(BusinessCode::PermissionDenied));
    }
    let (size, offset) = crate::service::page_params(page_size, page_token)?;
    let all: Vec<Permission> = Permission::all().to_vec();
    let end = offset.saturating_add(size).min(all.len());
    let items = all
        .iter()
        .skip(offset)
        .take(size)
        .map(|permission| v1::PermissionItem {
            code: permission.code().to_owned(),
            name: permission.name().to_owned(),
        })
        .collect();
    let next_page_token = if end < all.len() {
        end.to_string()
    } else {
        String::new()
    };
    Ok(v1::ListPermissionsResponse {
        items,
        next_page_token,
    })
}

/// Lists the registered admin RPC transports.
///
/// # Errors
/// Returns `permission_denied` without the permission dictionary grant.
pub fn list_api_resources(principal: &Principal) -> Result<v1::ListApiResourcesResponse, ApiError> {
    if !principal.can(Permission::PermissionRead) {
        return Err(ApiError::new(BusinessCode::PermissionDenied));
    }
    let items = ENDPOINTS
        .iter()
        .map(|endpoint| {
            let (method, json_path) = endpoint.json_route();
            v1::ApiResourceItem {
                rpc: endpoint.name().to_owned(),
                json_method: method.to_owned(),
                json_path,
                protobuf_path: endpoint.protobuf_path(),
                role_scoped: Some(endpoint.role_scoped()),
            }
        })
        .collect();
    Ok(v1::ListApiResourcesResponse { items })
}

/// Replaces a role's permission set after the configured confirmations.
///
/// # Errors
/// Fails on invalid input, missing permissions or credentials, and stale writes.
pub async fn set_role_permissions(
    state: &AppState,
    principal: &Principal,
    session_token: &str,
    request: &v1::SetRolePermissionsRequest,
    now: OffsetDateTime,
) -> Result<v1::SetRolePermissionsResponse, ApiError> {
    set_role_permissions_with_audit(state, principal, session_token, request, now, None).await
}

pub(crate) async fn set_role_permissions_with_audit(
    state: &AppState,
    principal: &Principal,
    session_token: &str,
    request: &v1::SetRolePermissionsRequest,
    now: OffsetDateTime,
    audit: Option<&AuditWrite>,
) -> Result<v1::SetRolePermissionsResponse, ApiError> {
    if !principal.can(Permission::RolePermissionWrite) {
        return Err(ApiError::new(BusinessCode::PermissionDenied));
    }
    let permissions = parse_role_permissions(&request.role_id, &request.permissions)?;
    let change = role_permissions_change(
        &request.role_id,
        &permissions,
        request.expected_revision,
        request.grant_scope.as_ref(),
        request.rpc_scope.as_ref(),
    )?;
    let auth =
        super::security::write_auth(principal, session_token, &[Permission::RolePermissionWrite]);
    let canonical = change.change();
    let confirmation = if state.config.sensitive_confirmation {
        let Some(token) = request
            .confirmation_token
            .as_deref()
            .filter(|token| !token.is_empty())
        else {
            return Err(preview_set_role_permissions(state, change, &auth, now).await);
        };
        Some(ConfirmationConsume {
            token,
            session: session_token,
            method: "iam.set_role_permissions",
            target: change.role_id,
            change: &canonical,
            revision: change.revision,
        })
    } else {
        None
    };
    let write = SensitiveWrite {
        confirmation,
        step_up_token: step_up_token(request.step_up_token.as_deref()),
        clock: state.clock.as_ref(),
        audit,
    };
    match state.store.set_role_permissions(change, &auth, write).await {
        Ok(updated) => Ok(set_role_permissions_response(&updated)),
        Err(error) if error.code() == BusinessCode::ConfirmationRequired => {
            Err(preview_set_role_permissions(state, change, &auth, now).await)
        }
        Err(error) => Err(error),
    }
}

/// Assigns a role to a user after business confirmation (when configured) and
/// operation-specific verification of the administrator's TOTP.
///
/// # Errors
///
/// Returns `permission_denied`, `not_found`, `revision_conflict`,
/// `confirmation_required`, or `step_up_required`.
pub async fn assign_role(
    state: &AppState,
    principal: &Principal,
    session_token: &str,
    request: &v1::AssignRoleRequest,
    now: OffsetDateTime,
) -> Result<v1::AssignRoleResponse, ApiError> {
    assign_role_with_audit(state, principal, session_token, request, now, None).await
}

pub(crate) async fn assign_role_with_audit(
    state: &AppState,
    principal: &Principal,
    session_token: &str,
    request: &v1::AssignRoleRequest,
    now: OffsetDateTime,
    audit: Option<&AuditWrite>,
) -> Result<v1::AssignRoleResponse, ApiError> {
    if !principal.can(Permission::UserRoleAssign) {
        return Err(ApiError::new(BusinessCode::PermissionDenied));
    }
    let assignment = role_assignment(
        &request.user_id,
        &request.role_id,
        request.expected_revision,
    )?;
    let auth = role_assignment_auth(principal, session_token);
    let change = assignment.change();
    let confirmation = request
        .confirmation_token
        .as_deref()
        .filter(|token| !token.is_empty());
    let confirmation = if state.config.sensitive_confirmation {
        let Some(token) = confirmation else {
            return Err(preview_assign_role(state, assignment, &auth, now).await);
        };
        Some(ConfirmationConsume {
            token,
            session: session_token,
            method: "iam.assign_role",
            target: assignment.user_id,
            change: &change,
            revision: assignment.revision,
        })
    } else {
        None
    };
    match state
        .store
        .assign_role(
            assignment,
            &auth,
            SensitiveWrite {
                confirmation,
                step_up_token: step_up_token(request.step_up_token.as_deref()),
                clock: state.clock.as_ref(),
                audit,
            },
        )
        .await
    {
        Ok(updated) => Ok(v1::AssignRoleResponse {
            revision: updated.revision,
            role_ids: updated.role_ids,
        }),
        Err(err) if err.code() == BusinessCode::ConfirmationRequired => {
            Err(preview_assign_role(state, assignment, &auth, now).await)
        }
        Err(err) => Err(err),
    }
}

// Provider-specific IDs can contain previously registered Unicode values.
pub(super) fn valid_user_id(user_id: &str) -> bool {
    !user_id.is_empty()
        && user_id.len() <= 1020
        && user_id.chars().count() <= 255
        && !user_id.chars().any(char::is_control)
}

pub(crate) fn role_assignment<'a>(
    user_id: &'a str,
    role_id: &'a str,
    revision: i64,
) -> Result<RoleAssignment<'a>, ApiError> {
    let mut fields = Vec::new();
    if !valid_user_id(user_id) {
        fields.push(FieldError {
            field: "userId",
            reason: "invalid",
        });
    }
    if !valid_role_id(role_id) {
        fields.push(FieldError {
            field: "roleId",
            reason: "invalid",
        });
    }
    if revision < 1 {
        fields.push(FieldError {
            field: "expectedRevision",
            reason: "invalid",
        });
    }
    if !fields.is_empty() {
        return Err(ApiError::invalid_field(fields));
    }
    Ok(RoleAssignment {
        user_id,
        role_id,
        revision,
    })
}

pub(crate) fn valid_role_id(role_id: &str) -> bool {
    !role_id.is_empty()
        && role_id.len() <= 255
        && role_id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.'))
}

pub(crate) fn role_permissions_change<'a>(
    role_id: &'a str,
    permissions: &'a [Permission],
    revision: i64,
    grant_scope: Option<&'a v1::RoleGrantScope>,
    rpc_scope: Option<&'a v1::RoleRpcScope>,
) -> Result<RolePermissionsChange<'a>, ApiError> {
    if !valid_role_id(role_id) {
        return Err(ApiError::invalid_field(vec![FieldError {
            field: "roleId",
            reason: "invalid",
        }]));
    }
    if revision < 1 {
        return Err(ApiError::invalid_field(vec![FieldError {
            field: "expectedRevision",
            reason: "invalid",
        }]));
    }
    Ok(RolePermissionsChange {
        role_id,
        permissions,
        revision,
        grant_scope: crate::domain::role_grants::GrantScopeChange::parse(grant_scope)?,
        rpc_scope: crate::domain::role_grants::GrantScopeChange::parse_rpcs(rpc_scope)?,
    })
}

pub(super) fn step_up_token(candidate: Option<&str>) -> &str {
    candidate
        .filter(|token| {
            token.len() == 32
                && token
                    .bytes()
                    .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
        })
        .unwrap_or_default()
}

pub(crate) fn role_assignment_auth<'a>(
    principal: &'a Principal,
    session_token: &'a str,
) -> WriteAuth<'a> {
    WriteAuth {
        session_token,
        operator_user_id: &principal.user_id,
        required: &[Permission::UserRoleAssign],
    }
}

/// Maps a role record to a `SetRolePermissionsResponse`.
fn set_role_permissions_response(
    role: &crate::store::RoleRecord,
) -> v1::SetRolePermissionsResponse {
    v1::SetRolePermissionsResponse {
        revision: role.revision,
        permissions: permission_codes(&role.permissions),
        grant_scope: crate::domain::role_grants::scope_view(role.grantable_role_ids.as_deref()),
        rpc_scope: crate::domain::role_grants::rpc_scope_view(role.allowed_rpcs.as_deref()),
    }
}

/// Re-reads the live authorization and target version before issuing a fresh
/// `confirmation_required` preview for a role-permission replacement (B3).
///
/// The revalidation and token issuance happen in one store transaction whose
/// first lock is the shared sensitive-write lock, so the diff can never combine
/// a stale revision with a newer permission set. Store errors (including
/// `service_unavailable`) are propagated unchanged.
#[allow(
    clippy::too_many_arguments,
    reason = "the recovery preview mirrors the RPC signature"
)]
async fn preview_set_role_permissions(
    state: &AppState,
    change: RolePermissionsChange<'_>,
    auth: &WriteAuth<'_>,
    now: OffsetDateTime,
) -> ApiError {
    match state
        .store
        .preview_set_role_permissions(change, auth, now + state.config.confirmation_ttl, now)
        .await
    {
        Ok(preview) => ApiError::confirmation(
            &preview.confirmation.token,
            &crate::service::rfc3339(preview.confirmation.expires_at),
            preview.diff,
        ),
        Err(error) => error,
    }
}

/// Re-reads the live authorization, target user revision, and target role
/// grantable scope before issuing a fresh `confirmation_required` preview for a
/// role assignment (B3).
///
/// The revalidation and token issuance happen in one store transaction whose
/// first lock is the shared sensitive-write lock. Store errors (including
/// `service_unavailable`) are propagated unchanged.
async fn preview_assign_role(
    state: &AppState,
    assignment: RoleAssignment<'_>,
    auth: &WriteAuth<'_>,
    now: OffsetDateTime,
) -> ApiError {
    let change = assignment.change();
    let expires_at = now + state.config.confirmation_ttl;
    match state
        .store
        .preview_assign_role(
            assignment.user_id,
            assignment.role_id,
            assignment.revision,
            auth,
            "iam.assign_role",
            &change,
            expires_at,
            now,
        )
        .await
    {
        Ok(preview) => ApiError::confirmation(
            &preview.confirmation.token,
            &crate::service::rfc3339(preview.confirmation.expires_at),
            preview.diff,
        ),
        Err(error) => error,
    }
}

/// Parses and de-duplicates a permission code list, rejecting unknown codes.
pub(crate) fn parse_role_permissions(
    role_id: &str,
    codes: &[String],
) -> Result<Vec<Permission>, ApiError> {
    if codes.len() > 64 || codes.iter().any(|code| code.len() > 64) {
        return Err(ApiError::invalid_field(vec![FieldError {
            field: "permissions",
            reason: "invalid",
        }]));
    }
    let mut permissions = Vec::new();
    for code in codes {
        let Some(permission) = Permission::from_code(code) else {
            return Err(ApiError::invalid_field(vec![FieldError {
                field: "permissions",
                reason: "unknown_permission",
            }]));
        };
        if !permissions.contains(&permission) {
            permissions.push(permission);
        }
    }
    // Older clients can omit newly seeded permissions when replacing the built-in role.
    if role_id == "admin" {
        for permission in [
            Permission::RateLimitManage,
            Permission::DepartmentManage,
            Permission::UserManage,
        ]
        .into_iter()
        .chain(Permission::INTEGRATION)
        {
            if !permissions.contains(&permission) {
                permissions.push(permission);
            }
        }
    }
    Ok(permissions)
}

/// Maps a permission slice to its code list in display order.
fn permission_codes(permissions: &[Permission]) -> Vec<String> {
    Permission::all()
        .into_iter()
        .filter(|permission| permissions.contains(permission))
        .map(|permission| permission.code().to_owned())
        .collect()
}

/// Maps a user record to its proto item view.
pub(crate) fn user_item(user: crate::store::UserRecord) -> v1::UserItem {
    v1::UserItem {
        user_id: user.id,
        display_name: user.display_name,
        status: user.status,
        role_ids: user.role_ids,
        revision: user.revision,
        department_id: user.department_id,
        last_login_at: user.last_login_at.map(super::rfc3339),
    }
}

/// Maps a role record to its proto item view.
fn role_item(role: crate::store::RoleRecord, can_manage_scope: bool) -> v1::RoleItem {
    let can_edit = can_manage_scope && role.id != "admin";
    v1::RoleItem {
        role_id: role.id,
        name: role.name,
        permissions: permission_codes(&role.permissions),
        revision: role.revision,
        grant_scope: crate::domain::role_grants::scope_view(role.grantable_role_ids.as_deref()),
        rpc_scope: crate::domain::role_grants::rpc_scope_view(role.allowed_rpcs.as_deref()),
        can_edit_grant_scope: can_edit.then_some(true),
    }
}

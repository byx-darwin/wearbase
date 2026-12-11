//! Department selection, directory authorization, and bounded tree changes.

use time::OffsetDateTime;

use super::{AppState, Principal};
use crate::{
    domain::{ApiError, BusinessCode, FieldError, Permission, audit::AuditWrite},
    proto::admin::v1::{
        DepartmentItem, ListDepartmentsRequest, ListDepartmentsResponse, SaveDepartmentRequest,
    },
    store::WriteAuth,
};

const MAX_DEPARTMENTS: usize = 500;

pub(crate) fn invalid(field: &'static str, reason: &'static str) -> ApiError {
    ApiError::invalid_field(vec![FieldError { field, reason }])
}

pub(crate) fn valid_id(id: &str) -> bool {
    id.len() == 32
        && id
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

pub(crate) async fn list(
    state: &AppState,
    principal: Option<&Principal>,
    request: &ListDepartmentsRequest,
    now: OffsetDateTime,
) -> Result<ListDepartmentsResponse, ApiError> {
    let directory_access = principal.is_some_and(|viewer| {
        viewer.can(Permission::UserRead)
            || viewer.can(Permission::AccessReview)
            || viewer.can(Permission::DepartmentManage)
    });
    if !directory_access {
        let Some(proof) = request.application_proof.as_deref() else {
            return Err(ApiError::new(if principal.is_some() {
                BusinessCode::PermissionDenied
            } else {
                BusinessCode::Unauthenticated
            }));
        };
        if state.store.lookup_proof(proof, now).await?.is_none() {
            return Err(ApiError::new(BusinessCode::Unauthenticated));
        }
    }
    let items = state.store.departments(directory_access).await?;
    Ok(ListDepartmentsResponse { items })
}

pub(crate) async fn save(
    state: &AppState,
    principal: &Principal,
    session_token: &str,
    request: &SaveDepartmentRequest,
    now: OffsetDateTime,
    audit: Option<&AuditWrite>,
) -> Result<DepartmentItem, ApiError> {
    let auth = WriteAuth {
        session_token,
        operator_user_id: &principal.user_id,
        required: &[Permission::DepartmentManage],
    };
    if !principal.can(Permission::DepartmentManage) {
        return Err(ApiError::new(BusinessCode::PermissionDenied));
    }
    for (field, id) in [
        ("id", request.id.as_deref()),
        ("parentId", request.parent_id.as_deref()),
    ] {
        if id.is_some_and(|value| !valid_id(value)) {
            return Err(invalid(field, "invalid"));
        }
    }
    state
        .store
        .save_department(request, &auth, now, audit)
        .await
}

pub(crate) fn prepare(
    departments: &[DepartmentItem],
    request: &SaveDepartmentRequest,
) -> Result<DepartmentItem, ApiError> {
    let mut next = if let Some(id) = &request.id {
        let current = departments
            .iter()
            .find(|item| item.id == *id)
            .ok_or_else(|| ApiError::new(BusinessCode::NotFound))?;
        if current.revision != request.expected_revision {
            return Err(ApiError::new(BusinessCode::RevisionConflict));
        }
        if request.delete {
            if departments
                .iter()
                .any(|item| item.parent_id.as_ref() == Some(id))
                || current.member_count.is_some_and(|count| count > 0)
            {
                return Err(ApiError::new(BusinessCode::RevisionConflict));
            }
            return Ok(current.clone());
        }
        DepartmentItem {
            revision: current.revision.saturating_add(1),
            ..current.clone()
        }
    } else {
        if request.delete || request.expected_revision != 0 {
            return Err(invalid("id", "required"));
        }
        if departments.len() >= MAX_DEPARTMENTS {
            return Err(invalid("name", "directory_full"));
        }
        DepartmentItem {
            id: crate::domain::totp::random_hex(16)?,
            revision: 1,
            ..DepartmentItem::default()
        }
    };

    let name = request.name.trim();
    if name.is_empty() || name.len() > 80 || name.chars().any(char::is_control) {
        return Err(invalid("name", "invalid"));
    }
    let parent_id = request.parent_id.as_deref();
    let mut ancestor = parent_id;
    for _ in 0..=departments.len() {
        let Some(id) = ancestor else { break };
        if id == next.id {
            return Err(invalid("parentId", "cycle"));
        }
        ancestor = departments
            .iter()
            .find(|item| item.id == id)
            .ok_or_else(|| invalid("parentId", "unknown"))?
            .parent_id
            .as_deref();
    }
    if ancestor.is_some() {
        return Err(invalid("parentId", "cycle"));
    }
    let folded = name.to_lowercase();
    if departments.iter().any(|item| {
        item.id != next.id
            && item.parent_id.as_deref() == parent_id
            && item.name.to_lowercase() == folded
    }) {
        return Err(invalid("name", "duplicate"));
    }
    name.clone_into(&mut next.name);
    next.parent_id.clone_from(&request.parent_id);
    Ok(next)
}

//! Department selection, directory authorization, and bounded tree changes.

use time::OffsetDateTime;

use super::domain::valid_id;
use crate::{
    domain::{ApiError, BusinessCode, Permission, invalid},
    modules::audit::domain::AuditWrite,
    proto::admin::v1::{
        DepartmentItem, ListDepartmentsRequest, ListDepartmentsResponse, SaveDepartmentRequest,
    },
    service::{AppState, Principal},
    store::WriteAuth,
};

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

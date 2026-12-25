//! In-memory test directory and store dispatch.

use time::OffsetDateTime;

use super::{Store, WriteAuth, authorize_inner};
use crate::{
    domain::{ApiError, BusinessCode},
    modules::audit::domain::AuditWrite,
    proto::admin::v1::{DepartmentItem, SaveDepartmentRequest},
};

impl Store {
    pub(crate) async fn departments(
        &self,
        with_members: bool,
    ) -> Result<Vec<DepartmentItem>, ApiError> {
        match self {
            Self::Memory(store) => {
                let state = store.lock().await;
                Ok(items(&state, with_members))
            }
            Self::Sql(store) => store.departments(with_members).await,
        }
    }

    pub(crate) async fn department_exists(&self, id: &str) -> Result<bool, ApiError> {
        match self {
            Self::Memory(store) => Ok(store.lock().await.departments.contains_key(id)),
            Self::Sql(store) => store.department_exists(id).await,
        }
    }

    pub(crate) async fn save_department(
        &self,
        request: &SaveDepartmentRequest,
        auth: &WriteAuth<'_>,
        now: OffsetDateTime,
        audit: Option<&AuditWrite>,
    ) -> Result<DepartmentItem, ApiError> {
        match self {
            Self::Memory(store) => {
                let mut state = store.lock().await;
                authorize_inner(&state, auth, now)?;
                let next =
                    crate::modules::organization::domain::prepare(&items(&state, true), request)?;
                if request.delete {
                    if state
                        .applications
                        .values()
                        .any(|app| app.department_id.as_deref() == Some(&next.id))
                    {
                        return Err(ApiError::new(BusinessCode::RevisionConflict));
                    }
                    state.departments.remove(&next.id);
                } else {
                    state.departments.insert(next.id.clone(), next.clone());
                }
                if let Some(audit) = audit {
                    state.audit.append(audit);
                }
                Ok(next)
            }
            Self::Sql(store) => store.save_department(request, auth, now, audit).await,
        }
    }
}

fn items(state: &super::State, with_members: bool) -> Vec<DepartmentItem> {
    let mut items: Vec<_> = state
        .departments
        .values()
        .map(|item| DepartmentItem {
            member_count: with_members.then(|| {
                i32::try_from(
                    state
                        .users
                        .values()
                        .filter(|user| user.department_id.as_deref() == Some(item.id.as_str()))
                        .count(),
                )
                .unwrap_or(i32::MAX)
            }),
            ..item.clone()
        })
        .collect();
    items.sort_unstable_by(|left, right| {
        left.name
            .cmp(&right.name)
            .then_with(|| left.id.cmp(&right.id))
    });
    items
}

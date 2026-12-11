//! Atomic memory-backed profile writes and dispatch to the durable store.

use time::OffsetDateTime;

use super::{Store, UserRecord, WriteAuth, authorize_inner, grantable_inner};
use crate::{
    domain::{ApiError, BusinessCode, audit::AuditWrite},
    proto::admin::v1::UpdateUserRequest,
    service::{departments::invalid, user_directory::prepare},
};

impl Store {
    pub(crate) async fn update_user(
        &self,
        request: &UpdateUserRequest,
        auth: &WriteAuth<'_>,
        now: OffsetDateTime,
        audit: Option<&AuditWrite>,
    ) -> Result<UserRecord, ApiError> {
        match self {
            Self::Memory(store) => {
                let mut state = store.lock().await;
                authorize_inner(&state, auth, now)?;
                let current = state
                    .users
                    .get(&request.user_id)
                    .cloned()
                    .ok_or_else(|| ApiError::new(BusinessCode::NotFound))?;
                if request
                    .department_id
                    .as_ref()
                    .is_some_and(|id| !state.departments.contains_key(id))
                {
                    return Err(invalid("departmentId", "unknown"));
                }
                let grantable = current
                    .role_ids
                    .iter()
                    .all(|role| grantable_inner(&state, auth.operator_user_id, role));
                let next = prepare(current, request, grantable)?;
                if next.status == "DISABLED" {
                    state
                        .sessions
                        .retain(|_, session| session.user_id != request.user_id);
                }
                state.users.insert(request.user_id.clone(), next.clone());
                if let Some(audit) = audit {
                    state.audit.append(audit);
                }
                Ok(next)
            }
            Self::Sql(store) => store.update_user(request, auth, now, audit).await,
        }
    }
}

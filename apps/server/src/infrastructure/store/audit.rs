//! Store dispatch and in-memory behavior for audit.

use super::{
    ApiError, AuditQuery, AuditRow, AuditWrite, BusinessCode, Store, WriteAuth, authorize_inner,
};

#[allow(
    clippy::missing_errors_doc,
    reason = "delegates forward each backend's own documented errors; the enum adds no new error \
              cases"
)]
impl Store {
    pub(crate) async fn append_audit_record(&self, event: &AuditWrite) -> Result<(), ApiError> {
        match self {
            Self::Memory(store) => {
                store.lock().await.audit.append(event);
                Ok(())
            }
            Self::Sql(store) => store.append_audit(&event.event).await,
        }
    }

    pub(crate) async fn list_audit_events(
        &self,
        query: &AuditQuery<'_>,
        auth: &WriteAuth<'_>,
        clock: &dyn crate::service::Clock,
    ) -> Result<Vec<AuditRow>, ApiError> {
        match self {
            Self::Memory(store) => {
                let limit = usize::try_from(query.limit.saturating_add(1))
                    .map_err(|_| ApiError::new(BusinessCode::InternalError))?;
                let state = store.lock().await;
                authorize_inner(&state, auth, clock.now_utc())?;
                Ok(state
                    .audit
                    .rows
                    .iter()
                    .rev()
                    .filter(|row| query.matches(row))
                    .take(limit)
                    .cloned()
                    .collect())
            }
            Self::Sql(store) => store.list_audit_events(query, auth, clock).await,
        }
    }
}

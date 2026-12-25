//! Shared store entry points for the named storage catalog.

use super::super::{Store, WriteAuth, authorize_inner};
use crate::{
    domain::ApiError,
    modules::{
        audit::domain::AuditWrite,
        storage::domain::{TopologyChange, apply_change},
    },
    proto::admin::v1::StorageTopology,
    service::Clock,
};

impl Store {
    pub(crate) async fn storage_topology(
        &self,
        auth: &WriteAuth<'_>,
        clock: &dyn Clock,
    ) -> Result<StorageTopology, ApiError> {
        match self {
            Self::Memory(store) => {
                let state = store.lock().await;
                authorize_inner(&state, auth, clock.now_utc())?;
                let mut view = state.integrations.topology.clone();
                view.revision = Some(view.revision.unwrap_or_default());
                Ok(view)
            }
            Self::Sql(store) => store.storage_topology(auth, clock).await,
        }
    }

    pub(crate) async fn save_storage_topology(
        &self,
        revision: i64,
        mut change: TopologyChange,
        auth: &WriteAuth<'_>,
        clock: &dyn Clock,
        audit: Option<&AuditWrite>,
    ) -> Result<StorageTopology, ApiError> {
        match self {
            Self::Memory(store) => {
                let mut state = store.lock().await;
                authorize_inner(&state, auth, clock.now_utc())?;
                apply_change(&mut state.integrations.topology, revision, &mut change)?;
                if let Some(audit) = audit {
                    state.audit.append(audit);
                }
                Ok(state.integrations.topology.clone())
            }
            Self::Sql(store) => {
                store
                    .save_storage_topology(revision, change, auth, clock, audit)
                    .await
            }
        }
    }
}

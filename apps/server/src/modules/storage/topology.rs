//! Permission-scoped operations on named storage metadata.

use time::OffsetDateTime;

use crate::{
    domain::{ApiError, Permission},
    modules::{
        audit::{domain::AuditWrite, service::AuditedInput},
        iam::security::write_auth,
        storage::domain::read_change,
    },
    proto::admin::v1::{GetStorageTopologyRequest, SaveStorageTopologyRequest, StorageTopology},
    service::{AppState, Principal},
    shared::channels::authorize,
};

impl AuditedInput for SaveStorageTopologyRequest {
    fn submitted_confirmation(&self) -> bool {
        false
    }
}

pub(crate) async fn get(
    state: &AppState,
    principal: &Principal,
    session: &str,
    _request: &GetStorageTopologyRequest,
) -> Result<StorageTopology, ApiError> {
    let permission = if principal.can(Permission::StorageConfigure) {
        Permission::StorageConfigure
    } else {
        Permission::StorageRead
    };
    let required = authorize(principal, permission)?;
    let auth = write_auth(principal, session, &required);
    state
        .store
        .storage_topology(&auth, state.clock.as_ref())
        .await
}

pub(crate) async fn save(
    state: &AppState,
    principal: &Principal,
    session: &str,
    request: &SaveStorageTopologyRequest,
    _now: OffsetDateTime,
    audit: Option<&AuditWrite>,
) -> Result<StorageTopology, ApiError> {
    let required = authorize(principal, Permission::StorageConfigure)?;
    let auth = write_auth(principal, session, &required);
    let (revision, change) = read_change(request)?;
    state
        .store
        .save_storage_topology(revision, change, &auth, state.clock.as_ref(), audit)
        .await
}

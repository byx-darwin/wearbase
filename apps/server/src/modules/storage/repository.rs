//! Reads and revises the relational storage catalog in the authorization transaction.

use laravel::db;

use crate::{
    domain::ApiError,
    modules::{
        audit::domain::AuditWrite,
        storage::domain::{TopologyChange, apply_change},
    },
    proto::admin::v1::{StorageBucket, StorageLocation, StorageTopology},
    service::Clock,
    sql_store::{SqlStore, recover_api_error, unavailable},
    store::WriteAuth,
};

async fn read_topology() -> Result<StorageTopology, ApiError> {
    let revision = db::query!("SELECT revision FROM admin_storage_catalog WHERE singleton")
        .use_write_connection()
        .scalar::<i64>()
        .await
        .map_err(unavailable)?
        .ok_or_else(ApiError::internal)?;
    let buckets = db::query!(
        "SELECT id, provider, name, region FROM admin_storage_buckets ORDER BY name, id"
    )
    .use_write_connection()
    .select()
    .await
    .map_err(unavailable)?
    .iter()
    .map(|row| {
        Ok(StorageBucket {
            id: Some(row.try_get("id").map_err(unavailable)?),
            provider: row.try_get("provider").map_err(unavailable)?,
            name: row.try_get("name").map_err(unavailable)?,
            region: row.try_get("region").map_err(unavailable)?,
        })
    })
    .collect::<Result<_, ApiError>>()?;
    let locations = db::query!(
        "SELECT id, name, bucket_id, prefix FROM admin_storage_locations ORDER BY name, id"
    )
    .use_write_connection()
    .select()
    .await
    .map_err(unavailable)?
    .iter()
    .map(|row| {
        Ok(StorageLocation {
            id: Some(row.try_get("id").map_err(unavailable)?),
            name: row.try_get("name").map_err(unavailable)?,
            bucket_id: row.try_get("bucket_id").map_err(unavailable)?,
            prefix: row.try_get("prefix").map_err(unavailable)?,
        })
    })
    .collect::<Result<_, ApiError>>()?;
    Ok(StorageTopology {
        revision: Some(revision),
        buckets,
        locations,
    })
}

async fn persist(change: &TopologyChange, revision: i64) -> Result<(), ApiError> {
    match change {
        TopologyChange::Bucket(bucket) => {
            let id = bucket.id.as_deref().ok_or_else(ApiError::internal)?;
            db::query!(
                "INSERT INTO admin_storage_buckets (id, provider, name, region)
                 VALUES ({id}, {bucket.provider}, {bucket.name}, {bucket.region})
                 ON CONFLICT (id) DO UPDATE SET provider = EXCLUDED.provider,
                 name = EXCLUDED.name, region = EXCLUDED.region"
            )
            .insert()
            .await
            .map_err(unavailable)?;
        }
        TopologyChange::Location(location) => {
            let id = location.id.as_deref().ok_or_else(ApiError::internal)?;
            db::query!(
                "INSERT INTO admin_storage_locations (id, name, bucket_id, prefix)
                VALUES ({id}, {location.name}, {location.bucket_id}, {location.prefix})
                ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name,
                bucket_id = EXCLUDED.bucket_id, prefix = EXCLUDED.prefix"
            )
            .insert()
            .await
            .map_err(unavailable)?;
        }
        TopologyChange::DeleteBucket(id) => {
            db::query!("DELETE FROM admin_storage_buckets WHERE id = {id}")
                .delete()
                .await
                .map_err(unavailable)?;
        }
        TopologyChange::DeleteLocation(id) => {
            db::query!("DELETE FROM admin_storage_locations WHERE id = {id}")
                .delete()
                .await
                .map_err(unavailable)?;
        }
    }
    db::query!("UPDATE admin_storage_catalog SET revision = {revision} WHERE singleton")
        .update()
        .await
        .map_err(unavailable)?;
    Ok(())
}

impl SqlStore {
    pub(crate) async fn storage_topology(
        &self,
        auth: &WriteAuth<'_>,
        clock: &dyn Clock,
    ) -> Result<StorageTopology, ApiError> {
        db::transaction(async |_tx| {
            self.lock_sensitive_write().await?;
            self.authorize_locked(auth, clock.now_utc()).await?;
            Ok(read_topology().await?)
        })
        .await
        .map_err(|err| recover_api_error(&err))
    }

    pub(crate) async fn save_storage_topology(
        &self,
        revision: i64,
        mut change: TopologyChange,
        auth: &WriteAuth<'_>,
        clock: &dyn Clock,
        audit: Option<&AuditWrite>,
    ) -> Result<StorageTopology, ApiError> {
        db::transaction(async |_tx| {
            self.lock_sensitive_write().await?;
            self.authorize_locked(auth, clock.now_utc()).await?;
            let mut topology = read_topology().await?;
            apply_change(&mut topology, revision, &mut change)?;
            persist(&change, topology.revision.ok_or_else(ApiError::internal)?).await?;
            if let Some(audit) = audit {
                self.append_audit(&audit.event).await?;
            }
            Ok(topology)
        })
        .await
        .map_err(|err| recover_api_error(&err))
    }
}

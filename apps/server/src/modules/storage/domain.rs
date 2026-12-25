//! Validated metadata and revision changes for the object-storage catalog.

use crate::{
    domain::{ApiError, BusinessCode, invalid},
    integrations::object_storage::{MAX_PREFIX_BYTES, ObjectVendor, dns_label, relative_path},
    proto::admin::v1::{
        IntegrationProvider, SaveStorageTopologyRequest, StorageBucket, StorageLocation,
        StorageTopology,
    },
    shared::{integration::IntegrationFamily, random::random_hex},
};

const MAX_ENTRIES: usize = 100;

#[derive(Debug)]
pub(crate) enum TopologyChange {
    Bucket(StorageBucket),
    Location(StorageLocation),
    DeleteBucket(String),
    DeleteLocation(String),
}

pub(crate) fn read_change(
    request: &SaveStorageTopologyRequest,
) -> Result<(i64, TopologyChange), ApiError> {
    let revision = request
        .expected_revision
        .filter(|revision| *revision >= 0)
        .ok_or_else(|| invalid("expectedRevision", "invalid"))?;
    let change = match (
        &request.bucket,
        &request.location,
        &request.delete_bucket_id,
        &request.delete_location_id,
    ) {
        (Some(bucket), None, None, None) => {
            let provider = IntegrationFamily::Storage.provider(bucket.provider)?;
            let vendor = if provider == IntegrationProvider::Oss {
                ObjectVendor::Oss
            } else {
                ObjectVendor::Cos
            };
            let name = bucket.name.trim();
            let region = bucket.region.trim();
            if !vendor.valid_bucket(name) {
                return Err(invalid("bucket.name", "invalid"));
            }
            if !dns_label(region, 3, 32) {
                return Err(invalid("bucket.region", "invalid"));
            }
            TopologyChange::Bucket(StorageBucket {
                id: bucket
                    .id
                    .as_deref()
                    .map(|id| checked_id(id, "bucket.id").map(str::to_owned))
                    .transpose()?,
                provider: provider.into(),
                name: name.to_owned(),
                region: region.to_owned(),
            })
        }
        (None, Some(location), None, None) => {
            let name = location.name.trim();
            if name.is_empty() || name.len() > 100 || location.name.chars().any(char::is_control) {
                return Err(invalid("location.name", "invalid"));
            }
            let prefix = checked_prefix(location.prefix.as_deref())?;
            TopologyChange::Location(StorageLocation {
                id: location
                    .id
                    .as_deref()
                    .map(|id| checked_id(id, "location.id").map(str::to_owned))
                    .transpose()?,
                name: name.to_owned(),
                bucket_id: checked_id(&location.bucket_id, "location.bucketId")?.to_owned(),
                prefix,
            })
        }
        (None, None, Some(id), None) => {
            TopologyChange::DeleteBucket(checked_id(id, "deleteBucketId")?.to_owned())
        }
        (None, None, None, Some(id)) => {
            TopologyChange::DeleteLocation(checked_id(id, "deleteLocationId")?.to_owned())
        }
        _ => return Err(invalid("change", "expected_single_operation")),
    };
    Ok((revision, change))
}

fn checked_id<'a>(id: &'a str, field: &'static str) -> Result<&'a str, ApiError> {
    if id.len() == 32
        && id
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
    {
        Ok(id)
    } else {
        Err(invalid(field, "invalid"))
    }
}

fn checked_prefix(prefix: Option<&str>) -> Result<Option<String>, ApiError> {
    let Some(prefix) = prefix.map(str::trim).filter(|prefix| !prefix.is_empty()) else {
        return Ok(None);
    };
    let prefix = prefix.strip_suffix('/').unwrap_or(prefix);
    if prefix.len() >= MAX_PREFIX_BYTES || !relative_path(prefix) {
        return Err(invalid("location.prefix", "invalid"));
    }
    Ok(Some(format!("{prefix}/")))
}

pub(crate) fn apply_change(
    topology: &mut StorageTopology,
    revision: i64,
    change: &mut TopologyChange,
) -> Result<(), ApiError> {
    if revision != topology.revision.unwrap_or_default() {
        return Err(ApiError::new(BusinessCode::RevisionConflict));
    }
    let next = revision.checked_add(1).ok_or_else(ApiError::internal)?;
    match change {
        TopologyChange::Bucket(bucket) => {
            if topology.buckets.iter().any(|entry| {
                entry.id != bucket.id
                    && entry.provider == bucket.provider
                    && entry.name == bucket.name
            }) {
                return Err(invalid("bucket.name", "duplicate"));
            }
            let index = record_index(&topology.buckets, bucket.id.as_deref(), |entry| {
                entry.id.as_deref()
            })?;
            if let Some(index) = index {
                topology
                    .buckets
                    .get_mut(index)
                    .ok_or_else(ApiError::internal)?
                    .clone_from(bucket);
            } else {
                bucket.id = Some(random_hex(16)?);
                topology.buckets.push(bucket.clone());
            }
            topology
                .buckets
                .sort_by(|first, second| (&first.name, &first.id).cmp(&(&second.name, &second.id)));
        }
        TopologyChange::Location(location) => {
            if !topology
                .buckets
                .iter()
                .any(|entry| entry.id.as_deref() == Some(location.bucket_id.as_str()))
            {
                return Err(invalid("location.bucketId", "unknown_bucket"));
            }
            if topology.locations.iter().any(|entry| {
                entry.id != location.id && entry.name.to_lowercase() == location.name.to_lowercase()
            }) {
                return Err(invalid("location.name", "duplicate"));
            }
            let index = record_index(&topology.locations, location.id.as_deref(), |entry| {
                entry.id.as_deref()
            })?;
            if let Some(index) = index {
                topology
                    .locations
                    .get_mut(index)
                    .ok_or_else(ApiError::internal)?
                    .clone_from(location);
            } else {
                location.id = Some(random_hex(16)?);
                topology.locations.push(location.clone());
            }
            topology
                .locations
                .sort_by(|first, second| (&first.name, &first.id).cmp(&(&second.name, &second.id)));
        }
        TopologyChange::DeleteBucket(id) => {
            if topology
                .locations
                .iter()
                .any(|entry| entry.bucket_id == *id)
            {
                return Err(invalid("deleteBucketId", "bucket_in_use"));
            }
            let index = record_index(&topology.buckets, Some(id), |entry| entry.id.as_deref())?
                .ok_or_else(ApiError::internal)?;
            topology.buckets.remove(index);
        }
        TopologyChange::DeleteLocation(id) => {
            let index = record_index(&topology.locations, Some(id), |entry| entry.id.as_deref())?
                .ok_or_else(ApiError::internal)?;
            topology.locations.remove(index);
        }
    }
    topology.revision = Some(next);
    Ok(())
}

fn record_index<T>(
    entries: &[T],
    id: Option<&str>,
    key: impl Fn(&T) -> Option<&str>,
) -> Result<Option<usize>, ApiError> {
    if let Some(id) = id {
        entries
            .iter()
            .position(|entry| key(entry) == Some(id))
            .map(Some)
            .ok_or_else(|| ApiError::new(BusinessCode::NotFound))
    } else if entries.len() >= MAX_ENTRIES {
        Err(invalid("change", "limit_reached"))
    } else {
        Ok(None)
    }
}

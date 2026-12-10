//! PostgreSQL interface limit settings. Redis stores only temporary counters.

use std::collections::HashMap;

use super::SqlStore;
use crate::{
    domain::{
        ApiError, BusinessCode,
        endpoint_limit::{Endpoint, EndpointQuota, EndpointRule},
    },
    service::Clock,
    store::WriteAuth,
};

fn unavailable() -> ApiError {
    ApiError::new(BusinessCode::ServiceUnavailable)
}

impl SqlStore {
    pub(crate) async fn endpoint_rule(&self, endpoint: Endpoint) -> Result<EndpointRule, ApiError> {
        use laravel::db;
        let name = endpoint.name();
        let row = db::query!(
            "SELECT revision, max_requests, window_seconds FROM admin_endpoint_limits
             WHERE endpoint = {name}"
        )
        .use_write_connection()
        .select_one()
        .await
        .map_err(|_| unavailable())?;
        row.as_ref()
            .map_or_else(|| Ok(EndpointRule::default()), row_rule)
    }

    pub(crate) async fn list_endpoint_rules(
        &self,
        auth: &WriteAuth<'_>,
        clock: &dyn Clock,
    ) -> Result<HashMap<Endpoint, EndpointRule>, ApiError> {
        use laravel::db;
        db::transaction(async |_tx| {
            self.lock_sensitive_write().await?;
            self.authorize_locked(auth, clock.now_utc()).await?;
            let rows = db::query!(
                "SELECT endpoint, revision, max_requests, window_seconds FROM \
                 admin_endpoint_limits"
            )
            .use_write_connection()
            .select()
            .await
            .map_err(|_| unavailable())?;
            let mut rules = HashMap::new();
            for row in &rows {
                let name: String = row.try_get("endpoint").map_err(|_| unavailable())?;
                if let Some(endpoint) = Endpoint::parse(&name) {
                    rules.insert(endpoint, row_rule(row)?);
                }
            }
            Ok(rules)
        })
        .await
        .map_err(|error| super::recover_api_error(&error))
    }

    pub(crate) async fn set_endpoint_rule(
        &self,
        endpoint: Endpoint,
        quota: Option<EndpointQuota>,
        expected_revision: i64,
        auth: &WriteAuth<'_>,
        clock: &dyn Clock,
    ) -> Result<EndpointRule, ApiError> {
        use laravel::db;
        db::transaction(async |_tx| {
            self.lock_sensitive_write().await?;
            self.authorize_locked(auth, clock.now_utc()).await?;
            let current = self.endpoint_rule(endpoint).await?;
            let revision = current.next_revision(expected_revision)?;
            let name = endpoint.name();
            let max_requests = quota
                .map(|quota| i32::try_from(quota.max_requests))
                .transpose()
                .map_err(|_| ApiError::new(BusinessCode::InternalError))?;
            let window_seconds = quota
                .map(|quota| i32::try_from(quota.window_seconds))
                .transpose()
                .map_err(|_| ApiError::new(BusinessCode::InternalError))?;
            let updated = db::query!(
                "INSERT INTO admin_endpoint_limits (endpoint, revision, max_requests, \
                 window_seconds)
                 VALUES ({name}, {revision}, {max_requests}, {window_seconds})
                 ON CONFLICT (endpoint) DO UPDATE SET revision = EXCLUDED.revision,
                   max_requests = EXCLUDED.max_requests, window_seconds = EXCLUDED.window_seconds
                 WHERE admin_endpoint_limits.revision = {expected_revision}"
            )
            .insert()
            .await
            .map_err(|_| unavailable())?;
            if updated.rows_affected() == 0 {
                return Err(ApiError::new(BusinessCode::RevisionConflict).into());
            }
            Ok(EndpointRule { revision, quota })
        })
        .await
        .map_err(|error| super::recover_api_error(&error))
    }
}

fn row_rule(row: &laravel::db::AnyRow) -> Result<EndpointRule, ApiError> {
    let max_requests: Option<i32> = row.try_get("max_requests").map_err(|_| unavailable())?;
    let window_seconds: Option<i32> = row.try_get("window_seconds").map_err(|_| unavailable())?;
    let quota = match (max_requests, window_seconds) {
        (None, None) => None,
        (Some(max_requests), Some(window_seconds)) => Some(EndpointQuota {
            max_requests: u32::try_from(max_requests).map_err(|_| unavailable())?,
            window_seconds: u32::try_from(window_seconds).map_err(|_| unavailable())?,
        }),
        _ => return Err(unavailable()),
    };
    Ok(EndpointRule {
        revision: row.try_get("revision").map_err(|_| unavailable())?,
        quota,
    })
}

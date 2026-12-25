//! PostgreSQL event storage and retention for the audit service.

use time::OffsetDateTime;

use crate::{
    domain::{ApiError, BusinessCode},
    modules::audit::domain::{AuditEvent, AuditQuery, AuditRow},
    proto::admin::v1::{AuditMethod, AuditOutcome},
    sql_store::SqlStore,
    store::WriteAuth,
};

fn unavailable<T>(_: T) -> ApiError {
    ApiError::new(BusinessCode::ServiceUnavailable)
}

impl SqlStore {
    pub(crate) async fn append_audit(&self, event: &AuditEvent) -> Result<(), ApiError> {
        use laravel::db;
        let occurred_at = event.occurred_at.unix_timestamp();
        let method = event.method.as_str_name();
        let outcome = event.outcome.as_str_name();
        let stats = event
            .monitor_query
            .as_ref()
            .map(serde_json::to_string)
            .transpose()
            .map_err(unavailable)?;
        db::query!(
            "INSERT INTO admin_audit_events (request_id, actor_user_id, method, occurred_at, \
             outcome, business_code, monitor_query)
             VALUES ({event.request_id}, {event.actor_user_id}, {method}, {occurred_at}, \
             {outcome}, {event.business_code}, CAST({stats} AS jsonb))"
        )
        .insert()
        .await
        .map_err(unavailable)?;
        Ok(())
    }

    pub(crate) async fn list_audit_events(
        &self,
        query: &AuditQuery<'_>,
        auth: &WriteAuth<'_>,
        clock: &dyn crate::service::Clock,
    ) -> Result<Vec<AuditRow>, ApiError> {
        laravel::db::transaction(async |_tx| {
            self.lock_sensitive_write().await?;
            self.authorize_locked(auth, clock.now_utc()).await?;
            Ok(Self::select_audit_events(query).await?)
        })
        .await
        .map_err(|error| crate::sql_store::recover_api_error(&error))
    }

    async fn select_audit_events(query: &AuditQuery<'_>) -> Result<Vec<AuditRow>, ApiError> {
        use laravel::db;
        let method = query.method.map(|method| method.as_str_name());
        let outcome = query.outcome.map(|outcome| outcome.as_str_name());
        let fetch = query.limit.saturating_add(1);
        let rows = db::query!(
            "SELECT id, request_id, actor_user_id, method, occurred_at, outcome, business_code
             FROM admin_audit_events
             WHERE occurred_at >= {query.from_inclusive} AND occurred_at < {query.to_exclusive}
               AND ({query.before_id}::bigint IS NULL OR id < {query.before_id})
               AND ({query.request_id}::text IS NULL OR request_id = {query.request_id})
               AND ({query.actor_user_id}::text IS NULL OR actor_user_id = {query.actor_user_id})
               AND ({method}::text IS NULL OR method = {method})
               AND ({outcome}::text IS NULL OR outcome = {outcome})
             ORDER BY id DESC LIMIT {fetch}"
        )
        .use_write_connection()
        .select()
        .await
        .map_err(unavailable)?;
        rows.iter().map(audit_row).collect()
    }

    pub(crate) async fn prune_audit_batch(&self, cutoff: i64) -> Result<u64, ApiError> {
        use laravel::db;
        db::query!(
            "DELETE FROM admin_audit_events WHERE id IN (
                SELECT id FROM admin_audit_events WHERE occurred_at < {cutoff}
                ORDER BY occurred_at, id LIMIT 1000
             )"
        )
        .delete()
        .await
        .map_err(unavailable)
    }
}

fn audit_row(row: &laravel::db::AnyRow) -> Result<AuditRow, ApiError> {
    let method: String = row.try_get("method").map_err(unavailable)?;
    let outcome: String = row.try_get("outcome").map_err(unavailable)?;
    let occurred_at: i64 = row.try_get("occurred_at").map_err(unavailable)?;
    Ok(AuditRow {
        id: row.try_get("id").map_err(unavailable)?,
        event: AuditEvent {
            monitor_query: None,
            request_id: row.try_get("request_id").map_err(unavailable)?,
            actor_user_id: row.try_get("actor_user_id").map_err(unavailable)?,
            method: AuditMethod::from_str_name(&method).ok_or_else(|| unavailable(()))?,
            occurred_at: OffsetDateTime::from_unix_timestamp(occurred_at).map_err(unavailable)?,
            outcome: AuditOutcome::from_str_name(&outcome).ok_or_else(|| unavailable(()))?,
            business_code: row.try_get("business_code").map_err(unavailable)?,
        },
    })
}

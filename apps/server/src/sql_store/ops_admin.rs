//! Incident access rechecks RPC scope under the same lock as permission changes.

use laravel::db::{self, AnyRow};
use sha2::{Digest, Sha256};
use time::OffsetDateTime;

use super::{SqlStore, recover_api_error};
use crate::{
    domain::{ApiError, BusinessCode, audit::AuditWrite, totp::Check},
    proto::admin::v1::{
        IncidentDetail, IncidentSummary, ListIncidentsRequest, ListIncidentsResponse,
        ReviewIncidentRequest,
    },
    service::{Clock, dispatch::matches_deployment, rfc3339},
    store::WriteAuth,
};

fn unavailable<T>(_: T) -> ApiError {
    ApiError::new(BusinessCode::ServiceUnavailable)
}

fn optional(row: &AnyRow, column: &str) -> Result<Option<String>, ApiError> {
    let text: String = row.try_get(column).map_err(unavailable)?;
    Ok((!text.is_empty()).then_some(text))
}

fn summary(row: &AnyRow) -> Result<IncidentSummary, ApiError> {
    let instant = |name: &str| {
        let timestamp = row.try_get(name).map_err(unavailable)?;
        OffsetDateTime::from_unix_timestamp(timestamp)
            .map(rfc3339)
            .map_err(unavailable)
    };
    Ok(IncidentSummary {
        id: row.try_get("id").map_err(unavailable)?,
        category: row.try_get("category").map_err(unavailable)?,
        summary: row.try_get("summary").map_err(unavailable)?,
        request_id: optional(row, "request_id")?,
        version: row.try_get("version").map_err(unavailable)?,
        occurrences: row.try_get("occurrences").map_err(unavailable)?,
        created_at: instant("created_at")?,
        updated_at: instant("updated_at")?,
        status: row.try_get("status").map_err(unavailable)?,
        revision: row.try_get("revision").map_err(unavailable)?,
    })
}

impl SqlStore {
    async fn authorize_incident(
        &self,
        auth: &WriteAuth<'_>,
        clock: &dyn Clock,
        rpc: &str,
    ) -> Result<(), ApiError> {
        self.lock_sensitive_write().await?;
        self.authorize_locked(auth, clock.now_utc()).await?;
        if !self
            .actor_grant_scope(auth.operator_user_id)
            .await?
            .allows_rpc(rpc)
        {
            return Err(ApiError::new(BusinessCode::PermissionDenied));
        }
        Ok(())
    }

    pub(crate) async fn list_incidents(
        &self,
        query: &ListIncidentsRequest,
        auth: &WriteAuth<'_>,
        clock: &dyn Clock,
    ) -> Result<ListIncidentsResponse, ApiError> {
        db::transaction(async |_tx| {
            self.authorize_incident(auth, clock, "AuditService/ListIncidents")
                .await?;
            let rows = db::query!(
                "SELECT id, category, summary, request_id, version, occurrences, created_at, \
                 updated_at, status, revision
                 FROM wearbase_incidents
                 WHERE ({query.status}::text IS NULL OR status = {query.status})
                   AND ({query.before_id}::text IS NULL OR (created_at, id) <
                        (SELECT created_at, id FROM wearbase_incidents WHERE id = \
                 {query.before_id}))
                 ORDER BY created_at DESC, id DESC LIMIT 21"
            )
            .use_write_connection()
            .select()
            .await
            .map_err(unavailable)?;
            let items = rows
                .iter()
                .take(20)
                .map(summary)
                .collect::<Result<Vec<_>, _>>()?;
            let next_before_id = if rows.len() > 20 {
                items.last().map(|item| item.id.clone())
            } else {
                None
            };
            Ok(ListIncidentsResponse {
                items,
                next_before_id,
            })
        })
        .await
        .map_err(|error| recover_api_error(&error))
    }

    pub(crate) async fn incident_detail(
        &self,
        id: &str,
        auth: &WriteAuth<'_>,
        clock: &dyn Clock,
    ) -> Result<IncidentDetail, ApiError> {
        db::transaction(async |_tx| {
            self.authorize_incident(auth, clock, "AuditService/GetIncident")
                .await?;
            let row = db::query!(
                "SELECT id, category, summary, request_id, version, occurrences, created_at, \
                 updated_at,
                        status, revision, diagnosis, patch, base_commit, patch_sha256, reviewer_id,
                        review_note, report, mr_title, mr_body FROM wearbase_incidents WHERE id = \
                 {id}"
            )
            .use_write_connection()
            .select_one()
            .await
            .map_err(unavailable)?
            .ok_or_else(|| ApiError::new(BusinessCode::NotFound))?;
            Ok(IncidentDetail {
                incident: Some(summary(&row)?),
                diagnosis: optional(&row, "diagnosis")?,
                patch: optional(&row, "patch")?,
                base_commit: optional(&row, "base_commit")?,
                patch_sha256: optional(&row, "patch_sha256")?,
                reviewer_id: optional(&row, "reviewer_id")?,
                review_note: optional(&row, "review_note")?,
                report: optional(&row, "report")?,
                mr_title: optional(&row, "mr_title")?,
                mr_body: optional(&row, "mr_body")?,
            })
        })
        .await
        .map_err(|error| recover_api_error(&error))
    }

    pub(crate) async fn review_incident(
        &self,
        request: &ReviewIncidentRequest,
        status: &str,
        auth: &WriteAuth<'_>,
        clock: &dyn Clock,
        audit: &AuditWrite,
    ) -> Result<IncidentSummary, ApiError> {
        db::transaction(async |_tx| {
            self.authorize_incident(auth, clock, "AuditService/ReviewIncident")
                .await?;
            // Lock the exact reviewed revision before consuming the one-time code.
            let row = db::query!(
                "SELECT id, category, summary, request_id, version, occurrences, created_at, \
                 updated_at,
                        status, revision, patch, base_commit FROM wearbase_incidents
                 WHERE id = {request.id} AND status = 'awaiting_review'
                   AND revision = {request.expected_revision} AND patch_sha256 = \
                 {request.patch_sha256}
                 FOR UPDATE"
            )
            .use_write_connection()
            .select_one()
            .await
            .map_err(unavailable)?
            .ok_or_else(|| ApiError::new(BusinessCode::RevisionConflict))?;
            let patch: String = row.try_get("patch").map_err(unavailable)?;
            if patch.is_empty() || hex::encode(Sha256::digest(patch)) != request.patch_sha256 {
                return Err(ApiError::new(BusinessCode::RevisionConflict).into());
            }
            if status == "approved"
                && !matches_deployment(
                    &row.try_get::<String>("version").map_err(unavailable)?,
                    &row.try_get::<String>("base_commit").map_err(unavailable)?,
                )
            {
                return Err(ApiError::new(BusinessCode::RevisionConflict).into());
            }
            let check = Check::Incident(&audit.event.request_id);
            let binding = self
                .totp_binding(auth.operator_user_id)
                .await?
                .ok_or_else(|| check.reject(clock.now_utc(), "missing_binding"))?;
            let now = clock.now_utc();
            let step = binding.fresh_step(&request.code, now, check)?;
            self.record_totp_step(auth.operator_user_id, step, now, check)
                .await?;
            let timestamp = now.unix_timestamp();
            let note = request.review_note.as_deref().unwrap_or_default().trim();
            let count = db::query!(
                "UPDATE wearbase_incidents SET status = {status}, reviewer_id = \
                 {auth.operator_user_id},
                        review_note = {note}, updated_at = {timestamp}, revision = revision + 1,
                        notify_pending = true, attempts = 0, next_attempt = 0, lease_until = 0, \
                 event_id = '', acknowledged = false, receipt_digest = ''
                 WHERE id = {request.id} AND revision = {request.expected_revision} AND status = \
                 'awaiting_review'"
            )
            .update()
            .await
            .map_err(unavailable)?;
            if count != 1 {
                return Err(ApiError::new(BusinessCode::RevisionConflict).into());
            }
            self.append_audit(&audit.event).await?;
            let mut item = summary(&row)?;
            item.updated_at = rfc3339(now);
            item.revision = item
                .revision
                .checked_add(1)
                .ok_or_else(ApiError::internal)?;
            status.clone_into(&mut item.status);
            Ok(item)
        })
        .await
        .map_err(|error| recover_api_error(&error))
    }
}

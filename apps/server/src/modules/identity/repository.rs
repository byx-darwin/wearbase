//! PostgreSQL identity transactions. Errors fail closed on database failure.

mod profile_email;
mod replacement;

use time::OffsetDateTime;

use crate::{
    domain::{ApiError, BusinessCode},
    modules::audit::domain::AuditWrite,
    proto::admin::v1::{ApplicationStatus, ReviewDecision},
    sql_store::{SqlStore, recover_api_error},
    store::{
        ApplicationListQuery, ApplicationRecord, ApplyOutcome, ConfirmationConsume,
        ListedApplication, PreviewOutcome, ReviewOutcome, WriteAuth,
    },
};

impl SqlStore {
    // ── Applications ───────────────────────────────────────────────────────

    // Called under the same write lock as account management and approval.
    // Admission checks that filter out disabled users cannot be used here.
    async fn ensure_new_subject(subject: &str) -> Result<(), ApiError> {
        use laravel::db;
        if db::query!("SELECT id FROM users WHERE subject = {subject} OR id = {subject} LIMIT 1")
            .use_write_connection()
            .select_one()
            .await
            .map_err(|_| ApiError::new(BusinessCode::ServiceUnavailable))?
            .is_some()
        {
            return Err(ApiError::new(BusinessCode::RevisionConflict));
        }
        Ok(())
    }

    // Only called inside the approval transaction. Creating the user starts
    // revision 1, assigning an initial role advances it to 2.
    async fn provision_user(
        existing: ApplicationRecord,
        role: Option<&str>,
    ) -> Result<(), ApiError> {
        use laravel::db;
        let subject = existing.subject;
        let display_name = existing.display_name;
        let department_id = existing.department_id;
        let user_revision = if role.is_some() { 2_i64 } else { 1 };
        let inserted = db::query!(
            "INSERT INTO users (id, subject, display_name, status, revision, department_id) \
             VALUES ({subject}, {subject}, {display_name}, 'ACTIVE', {user_revision}, \
             {department_id}) ON CONFLICT DO NOTHING"
        )
        .insert()
        .await
        .map_err(|_| ApiError::new(BusinessCode::ServiceUnavailable))?;
        if inserted.rows_affected() != 1 {
            return Err(ApiError::new(BusinessCode::RevisionConflict));
        }
        if let Some(role) = role {
            let added = db::query!(
                "INSERT INTO user_roles (user_id, role_id) VALUES ({subject}, {role}) ON CONFLICT \
                 DO NOTHING"
            )
            .insert()
            .await
            .map_err(|_| ApiError::new(BusinessCode::ServiceUnavailable))?;
            if added.rows_affected() != 1 {
                return Err(ApiError::new(BusinessCode::RevisionConflict));
            }
            Self::revoke_scoped_recipient_sessions(&subject, role).await?;
        }
        Ok(())
    }

    /// Records a pending application, or returns the existing pending record.
    ///
    /// The partial unique index on `(subject) WHERE status = 'PENDING'` makes this
    /// atomic without a read-then-insert race: the insert becomes a no-op when a
    /// pending application already exists, and the follow-up read returns the
    /// single pending row (this call's or a concurrent one's).
    ///
    /// # Errors
    ///
    /// Returns `service_unavailable` when the database is unreachable.
    pub(crate) async fn apply(
        &self,
        subject: &str,
        display_name: &str,
        department_id: Option<&str>,
    ) -> Result<ApplyOutcome, ApiError> {
        use laravel::db;

        let id = crate::shared::random::random_hex(16)?;
        db::transaction(async |_tx| {
            self.lock_sensitive_write().await?;
            Self::ensure_new_subject(subject).await?;
            if let Some(department) = department_id
                && !self.department_exists(department).await?
            {
                return Err(crate::domain::invalid("departmentId", "unknown").into());
            }
            db::query!(
                "INSERT INTO access_applications (id, subject, display_name, department_id, \
                 status, revision, created_at, updated_at)
                 VALUES ({id}, {subject}, {display_name}, {department_id}, 'PENDING', 1,
                         statement_timestamp() AT TIME ZONE 'UTC', statement_timestamp() AT TIME \
                 ZONE 'UTC')
                 ON CONFLICT (subject) WHERE status = 'PENDING' DO NOTHING"
            )
            .insert()
            .await
            .map_err(|_| ApiError::new(BusinessCode::ServiceUnavailable))?;

            let row = db::query!(
                "SELECT id, subject, display_name, status, role_id, note, revision, department_id
                 FROM access_applications WHERE subject = {subject} AND status = 'PENDING'
                 ORDER BY created_at DESC LIMIT 1"
            )
            .use_write_connection()
            .select_one()
            .await
            .map_err(|_| ApiError::new(BusinessCode::ServiceUnavailable))?;
            let application = row
                .as_ref()
                .map(application_row)
                .transpose()?
                .ok_or_else(|| ApiError::new(BusinessCode::ServiceUnavailable))?;
            Ok(ApplyOutcome {
                application_id: application.id,
                status: application.status,
            })
        })
        .await
        .map_err(|error| recover_api_error(&error))
    }

    /// Looks up an application by id.
    ///
    /// # Errors
    ///
    /// Returns `service_unavailable` when the database is unreachable.
    pub async fn application_by_id(&self, id: &str) -> Result<Option<ApplicationRecord>, ApiError> {
        use laravel::db;
        let row = db::query!(
            "SELECT id, subject, display_name, status, role_id, note, revision, department_id \
             FROM access_applications WHERE id = {id}"
        )
        .select_one()
        .await
        .map_err(|_| ApiError::new(BusinessCode::ServiceUnavailable))?;
        row.map(|row| application_row(&row)).transpose()
    }

    pub(crate) async fn list_applications(
        &self,
        query: ApplicationListQuery<'_>,
    ) -> Result<Vec<ListedApplication>, ApiError> {
        use laravel::db;
        let unavailable = |_| ApiError::new(BusinessCode::ServiceUnavailable);
        let status = query.status.map(|status| status.as_str_name());
        let limit = i64::try_from(query.limit).map_err(|_| ApiError::internal())?;
        let offset = i64::try_from(query.offset).map_err(|_| ApiError::internal())?;
        let rows = db::query!(
            "SELECT id, subject, display_name, status, role_id, note, revision, department_id,
                    FLOOR(EXTRACT(EPOCH FROM created_at))::bigint AS submitted_seconds
             FROM access_applications
             WHERE (CAST({status} AS text) IS NULL OR status = {status})
               AND (strpos(lower(display_name), {query.search}) > 0
                    OR strpos(lower(id), {query.search}) > 0)
             ORDER BY created_at DESC NULLS LAST, id DESC LIMIT {limit} OFFSET {offset}"
        )
        .use_write_connection()
        .select()
        .await
        .map_err(unavailable)?;
        rows.iter()
            .map(|row| {
                let submitted_seconds: Option<i64> = row
                    .try_get("submitted_seconds")
                    .map_err(|_| ApiError::new(BusinessCode::ServiceUnavailable))?;
                let submitted_at = submitted_seconds
                    .map(OffsetDateTime::from_unix_timestamp)
                    .transpose()
                    .map_err(|_| ApiError::internal())?;
                Ok((application_row(row)?, submitted_at))
            })
            .collect()
    }

    /// Looks up the most recent application owned by a subject.
    ///
    /// # Errors
    ///
    /// Returns `service_unavailable` when the database is unreachable.
    pub async fn application_by_subject(
        &self,
        subject: &str,
    ) -> Result<Option<ApplicationRecord>, ApiError> {
        use laravel::db;
        let row = db::query!(
            "SELECT id, subject, display_name, status, role_id, note, revision, department_id \
             FROM access_applications WHERE subject = {subject}
             ORDER BY (status = 'PENDING') DESC, created_at DESC NULLS LAST, id DESC LIMIT 1"
        )
        .select_one()
        .await
        .map_err(|_| ApiError::new(BusinessCode::ServiceUnavailable))?;
        row.map(|row| application_row(&row)).transpose()
    }

    /// Re-reads the live session, operator permissions, grantable target role,
    /// and target application lifecycle/revision, then issues a confirmation
    /// token inside one transaction whose first lock is the shared
    /// sensitive-write advisory lock.
    ///
    /// # Errors
    ///
    /// Returns `unauthenticated`, `permission_denied`, `not_found`,
    /// `revision_conflict`, or `service_unavailable`.
    #[allow(
        clippy::too_many_arguments,
        reason = "the preview binds the session, method, target, change, and revision"
    )]
    pub async fn preview_review(
        &self,
        application_id: &str,
        decision: ReviewDecision,
        role_id: Option<&str>,
        expected_revision: i64,
        auth: &WriteAuth<'_>,
        method: &str,
        change: &str,
        expires_at: OffsetDateTime,
        now: OffsetDateTime,
    ) -> Result<PreviewOutcome, ApiError> {
        use laravel::db;
        let status = match decision {
            ReviewDecision::Approve => ApplicationStatus::Approved,
            ReviewDecision::Reject => ApplicationStatus::Rejected,
            ReviewDecision::Unspecified => {
                return Err(ApiError::new(BusinessCode::InvalidField));
            }
        };
        laravel::db::transaction(async |_tx| {
            self.authorize(auth, now).await?;
            let row = db::query!(
                "SELECT id, subject, display_name, status, role_id, note, revision, department_id \
                 FROM access_applications WHERE id = {application_id} FOR UPDATE"
            )
            .use_write_connection()
            .select_one()
            .await
            .map_err(|_| ApiError::new(BusinessCode::ServiceUnavailable))?;
            let Some(row) = row else {
                return Err(ApiError::new(BusinessCode::NotFound).into());
            };
            let application = application_row(&row)?;
            if application.status != ApplicationStatus::Pending {
                return Err(ApiError::new(BusinessCode::RevisionConflict).into());
            }
            if application.revision != expected_revision {
                return Err(ApiError::new(BusinessCode::RevisionConflict).into());
            }
            if decision == ReviewDecision::Approve {
                Self::ensure_new_subject(&application.subject).await?;
            }
            if decision == ReviewDecision::Approve
                && let Some(role_id) = role_id
            {
                if db::query!("SELECT revision FROM roles WHERE id = {role_id} FOR UPDATE")
                    .use_write_connection()
                    .select_one()
                    .await
                    .map_err(|_| ApiError::new(BusinessCode::ServiceUnavailable))?
                    .is_none()
                {
                    return Err(ApiError::new(BusinessCode::NotFound).into());
                }
                if !self.grantable(auth.operator_user_id, role_id).await? {
                    return Err(ApiError::new(BusinessCode::PermissionDenied).into());
                }
            }
            let confirmation = self
                .issue_confirmation(
                    auth.session_token,
                    method,
                    application_id,
                    change,
                    expected_revision,
                    expires_at,
                )
                .await?;
            Ok(PreviewOutcome {
                confirmation,
                diff: crate::domain::ConfirmationDiff {
                    target: application_id.to_owned(),
                    before: serde_json::json!({
                        "status": application.status.as_str_name(),
                        "roleId": application.role_id,
                    }),
                    after: serde_json::json!({
                        "status": status.as_str_name(),
                        "roleId": if decision == ReviewDecision::Approve { role_id } else { None },
                    }),
                },
            })
        })
        .await
        .map_err(|error| recover_api_error(&error))
    }

    /// Applies a review decision with optimistic concurrency.
    ///
    /// The status transition is a single conditional update so an already
    /// terminal application can never be re-decided. Role grant re-checks the
    /// operator's live grantable scope before committing.
    ///
    /// # Errors
    ///
    /// Returns `not_found`, `revision_conflict`, `permission_denied`, or
    /// `confirmation_required` for a missing, stale, non-grantable, or
    /// unconfirmed change, and `service_unavailable` on database failure.
    #[allow(
        clippy::too_many_arguments,
        reason = "review mirrors the proto RPC signature with confirmation binding"
    )]
    pub(crate) async fn review(
        &self,
        application_id: &str,
        decision: ReviewDecision,
        role_id: Option<&str>,
        note: Option<&str>,
        expected_revision: i64,
        auth: &WriteAuth<'_>,
        confirmation: Option<ConfirmationConsume<'_>>,
        now: OffsetDateTime,
        audit: Option<&AuditWrite>,
    ) -> Result<ReviewOutcome, ApiError> {
        use laravel::db;
        let status = match decision {
            ReviewDecision::Approve => ApplicationStatus::Approved,
            ReviewDecision::Reject => ApplicationStatus::Rejected,
            ReviewDecision::Unspecified => return Err(ApiError::new(BusinessCode::InvalidField)),
        };
        let status_name = status.as_str_name();
        let role = role_id.unwrap_or("");
        let note = note.unwrap_or("");
        let new_revision = expected_revision.saturating_add(1);
        let now_unix = now.unix_timestamp();

        // The whole decision — authorization re-check, confirmation consumption,
        // terminal transition, and user/role provisioning — commits or rolls back
        // together, so a failure can never leave an approved-but-not-admitted
        // application or a consumed confirmation without its write.
        laravel::db::transaction(async |_tx| {
            // Re-verify the session and live action permission inside the
            // transaction, so a revocation or logout between the transport's
            // resolution and this write cannot commit against stale authority.
            self.authorize(auth, now).await?;

            // Re-read the target inside the transaction so a concurrent write
            // (or a stale preview) cannot commit against out-of-date state.
            let existing = self.application_by_id(application_id).await?;
            let Some(existing) = existing else {
                return Err(ApiError::new(BusinessCode::NotFound).into());
            };
            if existing.status != ApplicationStatus::Pending {
                return Err(ApiError::new(BusinessCode::RevisionConflict).into());
            }
            if existing.revision != expected_revision {
                return Err(ApiError::new(BusinessCode::RevisionConflict).into());
            }
            if decision == ReviewDecision::Approve {
                Self::ensure_new_subject(&existing.subject).await?;
            }

            // Approve-with-role re-checks the role and the operator's live
            // grantable scope here, inside the same transaction.
            let role_assigned = if decision == ReviewDecision::Approve && !role.is_empty() {
                if self.role(role).await?.is_none() {
                    return Err(ApiError::new(BusinessCode::NotFound).into());
                }
                if !self.grantable(auth.operator_user_id, role).await? {
                    return Err(ApiError::new(BusinessCode::PermissionDenied).into());
                }
                true
            } else {
                false
            };

            if let Some(confirmation) = confirmation {
                let removed = db::query!(
                    "DELETE FROM admin_confirmations WHERE token = {confirmation.token} AND \
                     session = {confirmation.session} AND method = {confirmation.method} AND \
                     target = {confirmation.target} AND change = {confirmation.change} AND \
                     revision = {confirmation.revision} AND expires_at > {now_unix}"
                )
                .delete()
                .await
                .map_err(|_| ApiError::new(BusinessCode::ServiceUnavailable))?;
                if removed == 0 {
                    return Err(ApiError::new(BusinessCode::ConfirmationRequired).into());
                }
            }

            let updated = db::query!(
                "UPDATE access_applications SET status = {status_name}, role_id = {role}, note = \
                 {note}, revision = {new_revision}, updated_at = statement_timestamp() AT TIME \
                 ZONE 'UTC'
                 WHERE id = {application_id} AND status = 'PENDING' AND revision = \
                 {expected_revision}"
            )
            .update()
            .await
            .map_err(|_| ApiError::new(BusinessCode::ServiceUnavailable))?;
            if updated == 0 {
                return Err(ApiError::new(BusinessCode::RevisionConflict).into());
            }

            if decision == ReviewDecision::Approve {
                Self::provision_user(existing, role_id.filter(|_| role_assigned)).await?;
            }
            if let Some(event) = audit {
                self.append_audit(&event.event).await?;
            }
            Ok(ReviewOutcome {
                status,
                role_assigned,
                revision: new_revision,
            })
        })
        .await
        .map_err(|error| recover_api_error(&error))
    }
}
/// Decodes an application row into its record.
fn application_row(row: &laravel::db::AnyRow) -> Result<ApplicationRecord, ApiError> {
    let id: String = row
        .try_get::<String>("id")
        .map_err(|_| ApiError::new(BusinessCode::ServiceUnavailable))?;
    let subject: String = row
        .try_get::<String>("subject")
        .map_err(|_| ApiError::new(BusinessCode::ServiceUnavailable))?;
    let display_name: String = row
        .try_get::<String>("display_name")
        .map_err(|_| ApiError::new(BusinessCode::ServiceUnavailable))?;
    let status: String = row
        .try_get::<String>("status")
        .map_err(|_| ApiError::new(BusinessCode::ServiceUnavailable))?;
    let role_id: Option<String> = row
        .try_get::<Option<String>>("role_id")
        .map_err(|_| ApiError::new(BusinessCode::ServiceUnavailable))?;
    let note: Option<String> = row
        .try_get::<Option<String>>("note")
        .map_err(|_| ApiError::new(BusinessCode::ServiceUnavailable))?;
    let revision: i64 = row
        .try_get::<i64>("revision")
        .map_err(|_| ApiError::new(BusinessCode::ServiceUnavailable))?;
    Ok(ApplicationRecord {
        department_id: row
            .try_get("department_id")
            .map_err(|_| ApiError::new(BusinessCode::ServiceUnavailable))?,
        id,
        subject,
        display_name,
        status: ApplicationStatus::from_str_name(&status).unwrap_or_default(),
        role_id,
        note,
        revision,
    })
}

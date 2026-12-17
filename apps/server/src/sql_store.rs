//! PostgreSQL-backed persistence for the v0.1 backend.
//!
//! The durable domain data (applications, users, roles, role/permission and
//! user/role junctions, and encrypted TOTP bindings) plus sessions and
//! confirmations live in PostgreSQL so they survive restarts. Short-term login
//! state (login states, application proofs, and login challenges) is delegated
//! to [`crate::short_term::ShortTermStore`], which is Redis-backed in
//! multi-instance deployments per the cross-module contract.
//!
//! Sensitive writes run inside a database transaction so authorization
//! re-checks, confirmation consumption, and the writes they guard commit or
//! roll back together.

mod audit;
mod departments;
mod integration;
mod menu_rules;
mod ops_admin;
mod profile_email;
mod quota;
mod replacement;
mod user_directory;

use secrecy::SecretString;
use time::OffsetDateTime;

use crate::{
    domain::{
        ApiError, BusinessCode, Confirmation, Permission, TotpSecret,
        audit::AuditWrite,
        confirmation_key,
        role_grants::{self, ActorScope, GrantScopeChange},
        step_up::{
            RoleAssignment, RolePermissionsChange, STEP_UP_OPERATIONS, StepUpAction, StepUpPolicy,
            StepUpTarget,
        },
        totp::Check,
    },
    proto::admin::v1::{ApplicationStatus, ReviewDecision},
    short_term::ShortTermStore,
    store::{
        ApplicationListQuery, ApplicationRecord, ApplyOutcome, ChallengePurpose,
        ConfirmationConsume, ListedApplication, PreviewOutcome, ReviewOutcome, RolePage,
        RoleRecord, SensitiveWrite, SessionLookup, SessionRecord, TotpBinding, TotpVerification,
        UserPage, UserRecord, WriteAuth,
    },
};

/// The transaction-scoped PostgreSQL advisory lock key that serializes every
/// v0.1 sensitive write (`Review`, `AssignRole`, `SetRolePermissions`).
///
/// A single key is the shared coordination rule between writes that *use* an
/// authorization and writes that *change* an authorization: every sensitive
/// write acquires this lock before reading the operator's live permission set
/// or the grantable target role, so a revocation, role-narrowing, or logout
/// cannot interleave with an in-flight write. A single lock also rules out
/// row-lock deadlocks that could otherwise arise when two transactions lock
/// the operator's roles and the target role in a different order.
const SENSITIVE_WRITE_LOCK_KEY: i64 = 0x5745_4152_4241_5345; // "WEARBASE"

/// A shared, cloneable handle to the PostgreSQL-backed store.
#[derive(Debug, Clone)]
pub struct SqlStore {
    short_term: ShortTermStore,
}

impl Default for SqlStore {
    fn default() -> Self {
        Self::new(ShortTermStore::memory())
    }
}

#[allow(
    clippy::missing_errors_doc,
    reason = "every method maps database failures to the same `service_unavailable` error; the \
              module-level documentation states the fail-closed contract"
)]
impl SqlStore {
    /// Creates a store bound to the application's default database connection
    /// and the given short-term state backend.
    #[must_use]
    pub fn new(short_term: ShortTermStore) -> Self {
        Self { short_term }
    }

    // ── Applications ───────────────────────────────────────────────────────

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

        let id = crate::domain::totp::random_hex(16)?;
        db::transaction(async |_tx| {
            self.lock_sensitive_write().await?;
            if let Some(department) = department_id
                && !self.department_exists(department).await?
            {
                return Err(crate::service::departments::invalid("departmentId", "unknown").into());
            }
            db::query!(
                "INSERT INTO access_applications (id, subject, display_name, department_id, \
                 status, revision)
                 VALUES ({id}, {subject}, {display_name}, {department_id}, 'PENDING', 1)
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
                    EXTRACT(EPOCH FROM created_at)::bigint AS submitted_seconds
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
             FROM access_applications WHERE subject = {subject} ORDER BY created_at DESC LIMIT 1"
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
    pub async fn review(
        &self,
        application_id: &str,
        decision: ReviewDecision,
        role_id: Option<&str>,
        note: Option<&str>,
        expected_revision: i64,
        auth: &WriteAuth<'_>,
        confirmation: Option<ConfirmationConsume<'_>>,
        now: OffsetDateTime,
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
                 {note}, revision = {new_revision} WHERE id = {application_id} AND status = \
                 'PENDING' AND revision = {expected_revision}"
            )
            .update()
            .await
            .map_err(|_| ApiError::new(BusinessCode::ServiceUnavailable))?;
            if updated == 0 {
                return Err(ApiError::new(BusinessCode::RevisionConflict).into());
            }

            if decision == ReviewDecision::Approve {
                let subject = existing.subject.clone();
                let display_name = existing.display_name.clone();
                let department_id = existing.department_id;
                db::query!(
                    "INSERT INTO users (id, subject, display_name, status, revision, \
                     department_id) VALUES ({subject}, {subject}, {display_name}, 'ACTIVE', 1, \
                     {department_id}) ON CONFLICT (id) DO NOTHING"
                )
                .insert()
                .await
                .map_err(|_| ApiError::new(BusinessCode::ServiceUnavailable))?;
                if role_assigned {
                    let added = db::query!(
                        "INSERT INTO user_roles (user_id, role_id) VALUES ({subject}, {role}) ON \
                         CONFLICT DO NOTHING"
                    )
                    .insert()
                    .await
                    .map_err(|_| ApiError::new(BusinessCode::ServiceUnavailable))?;
                    if added.rows_affected() > 0 {
                        Self::revoke_scoped_recipient_sessions(&subject, role).await?;
                    }
                }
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

    // ── Users, roles, permissions ─────────────────────────────────────────

    /// Lists users, ordered by id, returning the requested page.
    ///
    /// # Errors
    ///
    /// Returns `service_unavailable` when the database is unreachable.
    pub async fn list_users(&self, page_size: usize, offset: usize) -> Result<UserPage, ApiError> {
        use laravel::db;
        let limit = page_size.saturating_add(1);
        let rows = db::query!(
            "SELECT id, subject, display_name, status, revision, department_id, last_login_at \
             FROM users ORDER BY id LIMIT {limit} OFFSET {offset}"
        )
        .select()
        .await
        .map_err(|_| ApiError::new(BusinessCode::ServiceUnavailable))?;
        let (has_more, rows) = trim_page(rows, page_size);
        let mut users = Vec::with_capacity(rows.len());
        for row in rows {
            let id: String = row
                .try_get::<String>("id")
                .map_err(|_| ApiError::new(BusinessCode::ServiceUnavailable))?;
            let role_ids = self.role_ids_for(&id).await?;
            users.push(user_row(&row, &role_ids)?);
        }
        Ok(UserPage {
            users,
            next_token: cursor(offset, page_size, has_more),
        })
    }

    /// Lists roles, ordered by id, returning the requested page.
    ///
    /// # Errors
    ///
    /// Returns `service_unavailable` when the database is unreachable.
    pub async fn list_roles(&self, page_size: usize, offset: usize) -> Result<RolePage, ApiError> {
        use laravel::db;
        let limit = page_size.saturating_add(1);
        let rows = db::query!(
            "SELECT id, name, revision, grantable_role_ids, allowed_rpcs::text AS allowed_rpcs \
             FROM roles ORDER BY id LIMIT {limit} OFFSET {offset}"
        )
        .select()
        .await
        .map_err(|_| ApiError::new(BusinessCode::ServiceUnavailable))?;
        let (has_more, rows) = trim_page(rows, page_size);
        let mut roles = Vec::with_capacity(rows.len());
        for row in rows {
            let id: String = row
                .try_get::<String>("id")
                .map_err(|_| ApiError::new(BusinessCode::ServiceUnavailable))?;
            let name: String = row
                .try_get::<String>("name")
                .map_err(|_| ApiError::new(BusinessCode::ServiceUnavailable))?;
            let revision: i64 = row
                .try_get::<i64>("revision")
                .map_err(|_| ApiError::new(BusinessCode::ServiceUnavailable))?;
            roles.push(RoleRecord {
                grantable_role_ids: scoped_ids_row(&row, "grantable_role_ids")?,
                allowed_rpcs: scoped_ids_row(&row, "allowed_rpcs")?,
                permissions: self.permissions_for_role(&id).await?,
                id,
                name,
                revision,
            });
        }
        Ok(RolePage {
            roles,
            next_token: cursor(offset, page_size, has_more),
        })
    }

    /// Returns the role with the given id.
    ///
    /// # Errors
    ///
    /// Returns `service_unavailable` when the database is unreachable.
    pub async fn role(&self, id: &str) -> Result<Option<RoleRecord>, ApiError> {
        use laravel::db;
        let row = db::query!(
            "SELECT id, name, revision, grantable_role_ids, allowed_rpcs::text AS allowed_rpcs \
             FROM roles WHERE id = {id}"
        )
        .select_one()
        .await
        .map_err(|_| ApiError::new(BusinessCode::ServiceUnavailable))?;
        let Some(row) = row else {
            return Ok(None);
        };
        let name: String = row
            .try_get::<String>("name")
            .map_err(|_| ApiError::new(BusinessCode::ServiceUnavailable))?;
        let revision: i64 = row
            .try_get::<i64>("revision")
            .map_err(|_| ApiError::new(BusinessCode::ServiceUnavailable))?;
        Ok(Some(RoleRecord {
            grantable_role_ids: scoped_ids_row(&row, "grantable_role_ids")?,
            allowed_rpcs: scoped_ids_row(&row, "allowed_rpcs")?,
            permissions: self.permissions_for_role(id).await?,
            id: id.to_owned(),
            name,
            revision,
        }))
    }

    /// Re-reads the live session, operator permissions, target revision, and
    /// current permission set, then issues a confirmation token inside one
    /// transaction whose first lock is the shared sensitive-write advisory lock.
    ///
    /// # Errors
    ///
    /// Returns `unauthenticated`, `permission_denied`, `not_found`,
    /// `revision_conflict`, or `service_unavailable`; the last is preserved so a
    /// database outage is never reported as an internal error.
    pub(crate) async fn preview_set_role_permissions(
        &self,
        change: RolePermissionsChange<'_>,
        auth: &WriteAuth<'_>,
        expires_at: OffsetDateTime,
        now: OffsetDateTime,
    ) -> Result<PreviewOutcome, ApiError> {
        laravel::db::transaction(async |_tx| {
            self.authorize(auth, now).await?;
            self.check_role_permissions(change, auth).await?;
            let role = self
                .role(change.role_id)
                .await?
                .ok_or_else(|| ApiError::new(BusinessCode::NotFound))?;
            let diff = role_grants::permission_diff(&role, change);
            let confirmation = self
                .issue_confirmation(
                    auth.session_token,
                    "iam.set_role_permissions",
                    change.role_id,
                    &change.change(),
                    change.revision,
                    expires_at,
                )
                .await?;
            Ok(PreviewOutcome { confirmation, diff })
        })
        .await
        .map_err(|error| recover_api_error(&error))
    }

    /// Replaces a role's permission set with optimistic concurrency.
    ///
    /// # Errors
    ///
    /// Returns `not_found`, `revision_conflict`, `confirmation_required`, or
    /// `service_unavailable`.
    pub(crate) async fn set_role_permissions(
        &self,
        change: RolePermissionsChange<'_>,
        auth: &WriteAuth<'_>,
        write: SensitiveWrite<'_>,
    ) -> Result<RoleRecord, ApiError> {
        use laravel::db;
        let RolePermissionsChange {
            role_id,
            permissions,
            revision: expected_revision,
            grant_scope,
            rpc_scope,
        } = change;
        let new_revision = expected_revision.saturating_add(1);
        let audit = write.audit;
        laravel::db::transaction(async |_tx| {
            self.lock_sensitive_write().await?;
            self.authorize_locked(auth, write.clock.now_utc()).await?;
            self.check_role_permissions(change, auth).await?;
            self.consume_sensitive_write(StepUpTarget::SetRolePermissions(change), auth, write)
                .await?;
            let updated = db::query!(
                "UPDATE roles SET revision = {new_revision} WHERE id = {role_id} AND revision = \
                 {expected_revision}"
            )
            .update()
            .await
            .map_err(|_| ApiError::new(BusinessCode::ServiceUnavailable))?;
            if updated == 0 {
                return Err(ApiError::new(BusinessCode::RevisionConflict).into());
            }

            db::query!("DELETE FROM role_permissions WHERE role_id = {role_id}")
                .delete()
                .await
                .map_err(|_| ApiError::new(BusinessCode::ServiceUnavailable))?;
            for permission in permissions {
                let code = permission.code();
                db::query!(
                    "INSERT INTO role_permissions (role_id, permission_code) VALUES ({role_id}, \
                     {code}) ON CONFLICT DO NOTHING"
                )
                .insert()
                .await
                .map_err(|_| ApiError::new(BusinessCode::ServiceUnavailable))?;
            }

            if !matches!(grant_scope, GrantScopeChange::Preserve) {
                let ids = grant_scope
                    .resolve(None)
                    .map(serde_json::to_string)
                    .transpose()
                    .map_err(|_| ApiError::internal())?;
                db::query!("UPDATE roles SET grantable_role_ids = {ids} WHERE id = {role_id}")
                    .update()
                    .await
                    .map_err(|_| ApiError::new(BusinessCode::ServiceUnavailable))?;
            }
            if !matches!(rpc_scope, GrantScopeChange::Preserve) {
                let current = self
                    .role(role_id)
                    .await?
                    .ok_or_else(|| ApiError::new(BusinessCode::NotFound))?;
                if rpc_scope.changes(current.allowed_rpcs.as_deref()) {
                    let names = rpc_scope
                        .resolve(None)
                        .map(serde_json::to_string)
                        .transpose()
                        .map_err(|_| ApiError::internal())?;
                    db::query!(
                        "UPDATE roles SET allowed_rpcs = {names}::jsonb WHERE id = {role_id}"
                    )
                    .update()
                    .await
                    .map_err(|_| ApiError::new(BusinessCode::ServiceUnavailable))?;
                    db::query!(
                        "DELETE FROM admin_sessions AS s
                         WHERE EXISTS (SELECT 1 FROM user_roles WHERE user_id = s.user_id AND \
                         role_id = {role_id})
                           AND NOT EXISTS (SELECT 1 FROM user_roles WHERE user_id = s.user_id AND \
                         role_id = 'admin')"
                    )
                    .delete()
                    .await
                    .map_err(|_| ApiError::new(BusinessCode::ServiceUnavailable))?;
                }
            }
            if let Some(event) = audit {
                self.append_audit(&event.event).await?;
            }
            self.role(role_id)
                .await?
                .ok_or_else(|| ApiError::new(BusinessCode::NotFound).into())
        })
        .await
        .map_err(|error| recover_api_error(&error))
    }

    /// Returns the user with the given id.
    ///
    /// # Errors
    ///
    /// Returns `service_unavailable` when the database is unreachable.
    pub async fn user(&self, id: &str) -> Result<Option<UserRecord>, ApiError> {
        use laravel::db;
        let row = db::query!(
            "SELECT id, subject, display_name, status, revision, department_id, last_login_at \
             FROM users WHERE id = {id}"
        )
        .use_write_connection()
        .select_one()
        .await
        .map_err(|_| ApiError::new(BusinessCode::ServiceUnavailable))?;
        let Some(row) = row else {
            return Ok(None);
        };
        let record = user_row(&row, &self.role_ids_for(id).await?)?;
        Ok(Some(record))
    }

    /// Re-reads the live session, operator permissions, grantable target role,
    /// and target user revision, then issues a confirmation token inside one
    /// transaction whose first lock is the shared sensitive-write advisory lock.
    ///
    /// # Errors
    ///
    /// Returns `unauthenticated`, `permission_denied`, `not_found`,
    /// `revision_conflict`, or `service_unavailable`.
    #[allow(
        clippy::too_many_arguments,
        reason = "the preview binds the session, method, target, change, and revision"
    )]
    pub async fn preview_assign_role(
        &self,
        user_id: &str,
        role_id: &str,
        expected_revision: i64,
        auth: &WriteAuth<'_>,
        method: &str,
        change: &str,
        expires_at: OffsetDateTime,
        now: OffsetDateTime,
    ) -> Result<PreviewOutcome, ApiError> {
        use laravel::db;
        laravel::db::transaction(async |_tx| {
            self.authorize(auth, now).await?;
            let row = db::query!("SELECT revision FROM users WHERE id = {user_id} FOR UPDATE")
                .use_write_connection()
                .select_one()
                .await
                .map_err(|_| ApiError::new(BusinessCode::ServiceUnavailable))?;
            let Some(row) = row else {
                return Err(ApiError::new(BusinessCode::NotFound).into());
            };
            let revision: i64 = row
                .try_get::<i64>("revision")
                .map_err(|_| ApiError::new(BusinessCode::ServiceUnavailable))?;
            if revision != expected_revision {
                return Err(ApiError::new(BusinessCode::RevisionConflict).into());
            }
            let role = db::query!("SELECT revision FROM roles WHERE id = {role_id} FOR UPDATE")
                .use_write_connection()
                .select_one()
                .await
                .map_err(|_| ApiError::new(BusinessCode::ServiceUnavailable))?;
            if role.is_none() {
                return Err(ApiError::new(BusinessCode::NotFound).into());
            }
            if !self.grantable(auth.operator_user_id, role_id).await? {
                return Err(ApiError::new(BusinessCode::PermissionDenied).into());
            }
            let user = self
                .user(user_id)
                .await?
                .ok_or_else(|| ApiError::new(BusinessCode::NotFound))?;
            let mut after_roles = user.role_ids.clone();
            if !after_roles.iter().any(|role| role == role_id) {
                after_roles.push(role_id.to_owned());
            }
            let confirmation = self
                .issue_confirmation(
                    auth.session_token,
                    method,
                    user_id,
                    change,
                    expected_revision,
                    expires_at,
                )
                .await?;
            Ok(PreviewOutcome {
                confirmation,
                diff: crate::domain::ConfirmationDiff {
                    target: user_id.to_owned(),
                    before: serde_json::json!({ "roleIds": user.role_ids }),
                    after: serde_json::json!({ "roleIds": after_roles }),
                },
            })
        })
        .await
        .map_err(|error| recover_api_error(&error))
    }

    /// Adds a role to a user with optimistic concurrency, re-checking scope.
    ///
    /// # Errors
    ///
    /// Returns `not_found`, `revision_conflict`, `permission_denied`,
    /// `confirmation_required`, or `service_unavailable`.
    pub(crate) async fn assign_role(
        &self,
        assignment: RoleAssignment<'_>,
        auth: &WriteAuth<'_>,
        write: SensitiveWrite<'_>,
    ) -> Result<UserRecord, ApiError> {
        use laravel::db;
        let RoleAssignment {
            user_id,
            role_id,
            revision,
        } = assignment;
        let new_revision = revision.saturating_add(1);
        let audit = write.audit;
        laravel::db::transaction(async |_tx| {
            self.lock_sensitive_write().await?;
            self.authorize_locked(auth, write.clock.now_utc()).await?;
            self.check_role_assignment(assignment, auth).await?;
            self.consume_sensitive_write(StepUpTarget::AssignRole(assignment), auth, write)
                .await?;
            let updated = db::query!(
                "UPDATE users SET revision = {new_revision} WHERE id = {user_id} AND revision = \
                 {revision}"
            )
            .update()
            .await
            .map_err(|_| ApiError::new(BusinessCode::ServiceUnavailable))?;
            if updated == 0 {
                return Err(ApiError::new(BusinessCode::RevisionConflict).into());
            }
            let added = db::query!(
                "INSERT INTO user_roles (user_id, role_id) VALUES ({user_id}, {role_id}) ON \
                 CONFLICT DO NOTHING"
            )
            .insert()
            .await
            .map_err(|_| ApiError::new(BusinessCode::ServiceUnavailable))?;
            if added.rows_affected() > 0 {
                Self::revoke_scoped_recipient_sessions(user_id, role_id).await?;
            }
            if let Some(event) = audit {
                self.append_audit(&event.event).await?;
            }
            self.user(user_id)
                .await?
                .ok_or_else(|| ApiError::new(BusinessCode::NotFound).into())
        })
        .await
        .map_err(|error| recover_api_error(&error))
    }

    async fn revoke_scoped_recipient_sessions(
        user_id: &str,
        role_id: &str,
    ) -> Result<(), ApiError> {
        use laravel::db;
        db::query!(
            "DELETE FROM admin_sessions
             WHERE user_id = {user_id}
               AND EXISTS (SELECT 1 FROM roles WHERE id = {role_id} AND allowed_rpcs IS NOT NULL)
               AND NOT EXISTS (SELECT 1 FROM user_roles WHERE user_id = {user_id} AND role_id = \
             'admin')"
        )
        .delete()
        .await
        .map_err(|_| ApiError::new(BusinessCode::ServiceUnavailable))?;
        Ok(())
    }

    pub(crate) async fn list_step_up_policies(
        &self,
        auth: &WriteAuth<'_>,
        clock: &dyn crate::service::Clock,
    ) -> Result<Vec<StepUpPolicy>, ApiError> {
        laravel::db::transaction(async |_tx| {
            self.lock_sensitive_write().await?;
            self.authorize_locked(auth, clock.now_utc()).await?;
            let mut policies = Vec::with_capacity(STEP_UP_OPERATIONS.len());
            for operation in STEP_UP_OPERATIONS {
                policies.push(self.step_up_policy(operation).await?);
            }
            Ok(policies)
        })
        .await
        .map_err(|error| recover_api_error(&error))
    }

    pub(crate) async fn set_step_up_policy(
        &self,
        mut requested: StepUpPolicy,
        auth: &WriteAuth<'_>,
        clock: &dyn crate::service::Clock,
        audit: Option<&AuditWrite>,
    ) -> Result<StepUpPolicy, ApiError> {
        use laravel::db;
        laravel::db::transaction(async |_tx| {
            self.lock_sensitive_write().await?;
            self.authorize_locked(auth, clock.now_utc()).await?;
            let current = self.step_up_policy(requested.operation).await?;
            let revision = current.next_revision(requested.revision)?;
            let operation = requested.operation.wire().as_str_name();
            let updated = db::query!(
                "UPDATE admin_step_up_policies SET required = {requested.required},                  ttl_seconds = {requested.ttl_seconds}, revision = {revision} WHERE                  operation = {operation} AND revision = {requested.revision}"
            ).update().await.map_err(|_| ApiError::new(BusinessCode::ServiceUnavailable))?;
            if updated == 0 {
                return Err(ApiError::new(BusinessCode::RevisionConflict).into());
            }
            if let Some(event) = audit {
                self.append_audit(&event.event).await?;
            }
            requested.revision = revision;
            Ok(requested)
        }).await.map_err(|error| recover_api_error(&error))
    }

    async fn step_up_policy(&self, operation: StepUpAction) -> Result<StepUpPolicy, ApiError> {
        use laravel::db;
        let name = operation.wire().as_str_name();
        let unavailable = |_| ApiError::new(BusinessCode::ServiceUnavailable);
        let row = db::query!(
            "SELECT required, ttl_seconds, revision FROM admin_step_up_policies WHERE operation = \
             {name}"
        )
        .use_write_connection()
        .select_one()
        .await
        .map_err(unavailable)?
        .ok_or_else(|| ApiError::new(BusinessCode::ServiceUnavailable))?;
        Ok(StepUpPolicy {
            operation,
            required: row
                .try_get("required")
                .map_err(|_| ApiError::new(BusinessCode::ServiceUnavailable))?,
            ttl_seconds: row
                .try_get("ttl_seconds")
                .map_err(|_| ApiError::new(BusinessCode::ServiceUnavailable))?,
            revision: row
                .try_get("revision")
                .map_err(|_| ApiError::new(BusinessCode::ServiceUnavailable))?,
        })
    }

    pub(crate) async fn verify_step_up(
        &self,
        target: StepUpTarget<'_>,
        auth: &WriteAuth<'_>,
        code: &str,
        clock: &dyn crate::service::Clock,
    ) -> Result<Confirmation, ApiError> {
        use laravel::db;
        laravel::db::transaction(async |_tx| {
            self.lock_sensitive_write().await?;
            self.authorize_locked(auth, clock.now_utc()).await?;
            match target {
                StepUpTarget::AssignRole(assignment) => self.check_role_assignment(assignment, auth).await?,
                StepUpTarget::SetRolePermissions(change) => self.check_role_permissions(change, auth).await?,
                StepUpTarget::IntegrationConfig(change) => {
                    change.next_revision(Self::select_integration_config(change.provider).await?.revision)?;
                }
            }
            let policy = self.step_up_policy(target.operation()).await?;
            policy.verify_enabled()?;
            let binding = self.totp_binding(auth.operator_user_id).await?
                .ok_or_else(|| Check::StepUp.reject(clock.now_utc(), "missing_binding"))?;
            let now = clock.now_utc();
            let step = binding.fresh_step(code, now, Check::StepUp)?;
            self.record_totp_step(auth.operator_user_id, step, now, Check::StepUp).await?;
            let now_unix = now.unix_timestamp();
            db::query!(
                "DELETE FROM admin_confirmations WHERE token IN (SELECT token FROM                  admin_confirmations WHERE method LIKE 'step_up.%' AND expires_at <=                  {now_unix} LIMIT 100)"
            ).delete().await.map_err(|_| ApiError::new(BusinessCode::ServiceUnavailable))?;
            Ok(self.issue_confirmation(
                auth.session_token, target.operation().grant_method(), target.target(),
                &target.grant_change(policy), target.revision(),
                now + time::Duration::seconds(i64::from(policy.ttl_seconds)),
            ).await?)
        }).await.map_err(|error| recover_api_error(&error))
    }

    async fn check_role_permissions(
        &self,
        change: RolePermissionsChange<'_>,
        auth: &WriteAuth<'_>,
    ) -> Result<(), ApiError> {
        use laravel::db;
        let id = change.role_id;
        db::query!("SELECT id FROM roles WHERE id = {id} FOR UPDATE")
            .use_write_connection()
            .select_one()
            .await
            .map_err(|_| ApiError::new(BusinessCode::ServiceUnavailable))?
            .ok_or_else(|| ApiError::new(BusinessCode::NotFound))?;
        let role = self
            .role(change.role_id)
            .await?
            .ok_or_else(|| ApiError::new(BusinessCode::NotFound))?;
        if role.revision != change.revision {
            return Err(ApiError::new(BusinessCode::RevisionConflict));
        }
        self.actor_grant_scope(auth.operator_user_id)
            .await?
            .check_permission_edit(
                &role,
                change,
                &self.permissions_for_user(auth.operator_user_id).await?,
            )?;
        if let GrantScopeChange::Limit(ids) = change.grant_scope {
            let expected = i64::try_from(ids.len()).map_err(|_| ApiError::internal())?;
            let json = serde_json::to_string(ids).map_err(|_| ApiError::internal())?;
            let count: Option<i64> = db::query!(
                "SELECT count(*) FROM roles WHERE id IN (SELECT \
                 jsonb_array_elements_text({json}::jsonb))"
            )
            .use_write_connection()
            .scalar()
            .await
            .map_err(|_| ApiError::new(BusinessCode::ServiceUnavailable))?;
            if count != Some(expected) {
                return Err(role_grants::invalid("unknown_role"));
            }
        }
        Ok(())
    }

    async fn consume_sensitive_write(
        &self,
        target: StepUpTarget<'_>,
        auth: &WriteAuth<'_>,
        write: SensitiveWrite<'_>,
    ) -> Result<(), ApiError> {
        if let Some(confirmation) = write.confirmation {
            self.consume_write_token(
                &confirmation,
                write.clock.now_utc(),
                BusinessCode::ConfirmationRequired,
            )
            .await?;
        }
        let policy = self.step_up_policy(target.operation()).await?;
        if policy.required {
            self.consume_write_token(
                &ConfirmationConsume {
                    token: write.step_up_token,
                    session: auth.session_token,
                    method: target.operation().grant_method(),
                    target: target.target(),
                    change: &target.grant_change(policy),
                    revision: target.revision(),
                },
                write.clock.now_utc(),
                BusinessCode::StepUpRequired,
            )
            .await?;
        }
        Ok(())
    }

    async fn check_role_assignment(
        &self,
        assignment: RoleAssignment<'_>,
        auth: &WriteAuth<'_>,
    ) -> Result<(), ApiError> {
        let user = self
            .user(assignment.user_id)
            .await?
            .ok_or_else(|| ApiError::new(BusinessCode::NotFound))?;
        if user.revision != assignment.revision {
            return Err(ApiError::new(BusinessCode::RevisionConflict));
        }
        if self.role(assignment.role_id).await?.is_none() {
            return Err(ApiError::new(BusinessCode::NotFound));
        }
        if !self
            .grantable(auth.operator_user_id, assignment.role_id)
            .await?
        {
            return Err(ApiError::new(BusinessCode::PermissionDenied));
        }
        Ok(())
    }

    async fn consume_write_token(
        &self,
        binding: &ConfirmationConsume<'_>,
        now: OffsetDateTime,
        reason: BusinessCode,
    ) -> Result<(), ApiError> {
        use laravel::db;
        if binding.token.is_empty() {
            return Err(ApiError::new(reason));
        }
        let key = confirmation_key(binding.method, binding.token)?;
        let session_key = confirmation_key(binding.method, binding.session)?;
        let key: &str = &key;
        let session_key: &str = &session_key;
        let now_unix = now.unix_timestamp();
        let removed = db::query!(
            "DELETE FROM admin_confirmations WHERE token = {key} AND session = {session_key} AND \
             method = {binding.method} AND target = {binding.target} AND change = \
             {binding.change} AND revision = {binding.revision} AND expires_at > {now_unix}"
        )
        .delete()
        .await
        .map_err(|_| ApiError::new(BusinessCode::ServiceUnavailable))?;
        if removed == 0 {
            return Err(ApiError::new(reason));
        }
        Ok(())
    }

    // Shared by login and step-up so the last accepted time step always moves forward.
    async fn record_totp_step(
        &self,
        user_id: &str,
        step: u64,
        now: OffsetDateTime,
        check: Check<'_>,
    ) -> Result<(), ApiError> {
        use laravel::db;
        let step = i64::try_from(step).map_err(|_| ApiError::new(BusinessCode::InternalError))?;
        let updated = db::query!(
            "UPDATE totp_bindings SET last_step = {step} WHERE user_id = {user_id} AND (last_step \
             IS NULL OR last_step < {step})"
        )
        .update()
        .await
        .map_err(|_| ApiError::new(BusinessCode::ServiceUnavailable))?;
        if updated == 0 {
            return Err(check.reject(now, "step_conflict"));
        }
        Ok(())
    }

    /// Resolves a user's live effective permissions. Fails closed with
    /// `service_unavailable` when the database is unreachable, so a degraded
    /// authorization read is never mistaken for an empty permission set.
    ///
    /// # Errors
    ///
    /// Returns `service_unavailable` when the database is unreachable.
    pub async fn permissions_for_user(&self, user_id: &str) -> Result<Vec<Permission>, ApiError> {
        use laravel::db;
        let rows = db::query!(
            "SELECT rp.permission_code FROM user_roles ur JOIN role_permissions rp ON rp.role_id \
             = ur.role_id WHERE ur.user_id = {user_id}"
        )
        .select()
        .await
        .map_err(|_| ApiError::new(BusinessCode::ServiceUnavailable))?;
        let mut permissions = Vec::new();
        for row in rows {
            if let Ok(code) = row.try_get::<String>("permission_code")
                && let Some(permission) = Permission::from_code(&code)
                && !permissions.contains(&permission)
            {
                permissions.push(permission);
            }
        }
        Ok(permissions)
    }

    /// The provisioned user id for a subject that has been admitted.
    ///
    /// # Errors
    ///
    /// Returns `service_unavailable` when the database is unreachable.
    pub async fn admitted_user_id(&self, subject: &str) -> Result<Option<String>, ApiError> {
        use laravel::db;
        let row =
            db::query!("SELECT id FROM users WHERE subject = {subject} AND status = 'ACTIVE'")
                .select_one()
                .await
                .map_err(|_| ApiError::new(BusinessCode::ServiceUnavailable))?;
        Ok(row.and_then(|row| row.try_get::<String>("id").ok()))
    }

    /// Returns the active TOTP binding for a user, decrypting the stored secret.
    ///
    /// # Errors
    ///
    /// Returns `service_unavailable` when the database is unreachable or the
    /// stored secret cannot be decrypted.
    pub async fn totp_binding(&self, user_id: &str) -> Result<Option<TotpBinding>, ApiError> {
        use laravel::db;
        let row =
            db::query!("SELECT secret, last_step FROM totp_bindings WHERE user_id = {user_id}")
                .use_write_connection()
                .select_one()
                .await
                .map_err(|_| ApiError::new(BusinessCode::ServiceUnavailable))?;
        let Some(row) = row else {
            return Ok(None);
        };
        let ciphertext: String = row
            .try_get::<String>("secret")
            .map_err(|_| ApiError::new(BusinessCode::ServiceUnavailable))?;
        let secret = laravel::crypt::decrypt_string(&ciphertext)
            .map(SecretString::from)
            .map_err(|_| ApiError::new(BusinessCode::ServiceUnavailable))?;
        let last_step: Option<i64> = row
            .try_get::<Option<i64>>("last_step")
            .map_err(|_| ApiError::new(BusinessCode::ServiceUnavailable))?;
        Ok(Some(TotpBinding {
            secret,
            last_step: last_step.map(|step| u64::try_from(step).unwrap_or(0)),
        }))
    }

    /// Verifies a TOTP code against a challenge and commits the first-binding
    /// activation (or replay-prevention step) and a fresh formal session to
    /// PostgreSQL in one transaction, encrypted at rest.
    ///
    /// Single-consumption is enforced by the unique `totp_challenge_consumptions`
    /// key, inserted inside the same transaction that writes the binding/step and
    /// the session. Concurrent verifications of one challenge therefore serialise
    /// on that unique index and only one can ever issue a session. The Redis
    /// challenge removal after commit is best-effort cleanup: the database marker
    /// already guarantees single use, so a cleanup failure never withholds a
    /// committed session from the client.
    ///
    /// # Errors
    ///
    /// Returns `challenge_expired`, `application_not_approved`,
    /// `invalid_totp_code`, or `service_unavailable`.
    #[allow(
        clippy::too_many_lines,
        reason = "the verification, single-consumption marker, binding write, and session \
                  issuance must stay in one transaction and cannot be split"
    )]
    pub async fn verify_totp(
        &self,
        challenge: &str,
        code: &str,
        now: OffsetDateTime,
        session_expires_at: OffsetDateTime,
        request_id: &str,
    ) -> Result<TotpVerification, ApiError> {
        use laravel::db;

        // Read the (Redis-backed) challenge once. It is intentionally not
        // consumed here; single-consumption is enforced by the database marker
        // below, so two requests that both read a valid challenge can still only
        // issue one session.
        let challenge_record = self
            .short_term
            .challenge(challenge, now)
            .await?
            .ok_or_else(|| ApiError::new(BusinessCode::ChallengeExpired))?;

        if challenge_record.purpose != ChallengePurpose::Login {
            return Err(ApiError::new(BusinessCode::ChallengeExpired));
        }
        let now_unix = now.unix_timestamp();
        let session_expires_unix = session_expires_at.unix_timestamp();

        // Admission re-check, single-consumption marker, binding/time-step
        // write, and session issuance all commit in one transaction; a failure
        // rolls back every one of them.
        let (user_id, token, public_id, csrf_token, permissions, binding_was_required) =
            laravel::db::transaction(async move |_tx| {
                let row = db::query!(
                    "SELECT id FROM users WHERE subject = {challenge_record.subject}
                     AND status = 'ACTIVE' FOR UPDATE"
                )
                .use_write_connection()
                .select_one()
                .await
                .map_err(|_| ApiError::new(BusinessCode::ServiceUnavailable))?
                .ok_or_else(|| ApiError::new(BusinessCode::ApplicationNotApproved))?;
                let user_id: String = row
                    .try_get("id")
                    .map_err(|_| ApiError::new(BusinessCode::ServiceUnavailable))?;

                // Exactly one concurrent verification inserts this unique row.
                let consumed = db::query!(
                    "INSERT INTO totp_challenge_consumptions (challenge, user_id, consumed_at) \
                     VALUES ({challenge}, {user_id}, {now_unix}) ON CONFLICT (challenge) DO \
                     NOTHING"
                )
                .insert()
                .await
                .map_err(|_| ApiError::new(BusinessCode::ServiceUnavailable))?;
                if consumed.rows_affected() == 0 {
                    return Err(ApiError::new(BusinessCode::ChallengeExpired).into());
                }

                if challenge_record.binding_required {
                    let secret = challenge_record
                        .temp_secret
                        .as_ref()
                        .ok_or_else(|| ApiError::new(BusinessCode::ChallengeExpired))?;
                    let step =
                        Check::Enroll(request_id).verify(secret.secret(), code, now, None)?;
                    let ciphertext = laravel::crypt::encrypt_string(secret.secret())
                        .map_err(|_| ApiError::new(BusinessCode::ServiceUnavailable))?;
                    let step = i64::try_from(step).unwrap_or(i64::MAX);
                    // First binding must never overwrite an already-activated key.
                    let inserted = db::query!(
                        "INSERT INTO totp_bindings (user_id, secret, last_step) VALUES \
                         ({user_id}, {ciphertext}, {step}) ON CONFLICT (user_id) DO NOTHING"
                    )
                    .insert()
                    .await
                    .map_err(|_| ApiError::new(BusinessCode::ServiceUnavailable))?;
                    if inserted.rows_affected() == 0 {
                        return Err(ApiError::new(BusinessCode::ChallengeExpired).into());
                    }
                } else {
                    self.lock_totp_binding(&user_id).await?;
                    let binding = self
                        .totp_binding(&user_id)
                        .await?
                        .ok_or_else(|| ApiError::new(BusinessCode::ChallengeExpired))?;
                    let check = Check::Login(request_id);
                    let step = binding.fresh_step(code, now, check)?;
                    self.record_totp_step(&user_id, step, now, check).await?;
                }

                db::query!("UPDATE users SET last_login_at = {now_unix} WHERE id = {user_id}")
                    .update()
                    .await
                    .map_err(|_| ApiError::new(BusinessCode::ServiceUnavailable))?;
                let permissions = self.permissions_for_user(&user_id).await?;
                let token = crate::domain::totp::random_hex(32)?;
                let public_id = crate::domain::totp::random_hex(16)?;
                let csrf_token = crate::domain::totp::random_hex(16)?;
                let codes = permission_codes(&permissions).join(",");
                db::query!(
                    "INSERT INTO admin_sessions (token, public_id, user_id, permissions, \
                     csrf_token, expires_at) VALUES ({token}, {public_id}, {user_id}, {codes}, \
                     {csrf_token}, {session_expires_unix})"
                )
                .insert()
                .await
                .map_err(|_| ApiError::new(BusinessCode::ServiceUnavailable))?;

                Ok((
                    user_id,
                    token,
                    public_id,
                    csrf_token,
                    permissions,
                    challenge_record.binding_required,
                ))
            })
            .await
            .map_err(|error| recover_api_error(&error))?;

        // Best-effort cleanup after commit. The database marker already enforces
        // single use, so a Redis cleanup failure must not turn a committed
        // verification into a 503 and withhold the session from the client.
        if let Err(error) = self.short_term.remove_challenge(challenge).await {
            log_cleanup_failure(&error, request_id);
        }

        Ok(TotpVerification {
            user_id,
            binding_was_required,
            session_token: token,
            session_id: public_id,
            csrf_token,
            permissions,
            expires_at: session_expires_at,
        })
    }

    // ── Short-term login state (delegated) ─────────────────────────────────

    /// Creates a login state and returns its token.
    ///
    /// # Errors
    ///
    /// Returns `internal_error` on RNG failure or `service_unavailable` when the
    /// shared short-term backend is unavailable.
    pub async fn create_login_state(
        &self,
        purpose: ChallengePurpose,
        browser_nonce: &str,
        expires_at: OffsetDateTime,
    ) -> Result<String, ApiError> {
        self.short_term
            .create_login_state(purpose, browser_nonce, expires_at)
            .await
    }

    /// Consumes a login state bound to `browser_nonce`.
    ///
    /// # Errors
    ///
    /// Returns `service_unavailable` when the shared short-term backend is
    /// unavailable.
    pub async fn consume_login_state(
        &self,
        token: &str,
        browser_nonce: &str,
        now: OffsetDateTime,
    ) -> Result<Option<ChallengePurpose>, ApiError> {
        self.short_term
            .consume_login_state(token, browser_nonce, now)
            .await
    }

    /// Creates an application proof and returns its token.
    ///
    /// # Errors
    ///
    /// Returns `internal_error` on RNG failure or `service_unavailable` when the
    /// shared short-term backend is unavailable.
    pub async fn create_proof(
        &self,
        subject: &str,
        expires_at: OffsetDateTime,
    ) -> Result<String, ApiError> {
        self.short_term.create_proof(subject, expires_at).await
    }

    /// Reads the proof's subject until expiry, including after submission.
    pub async fn lookup_proof(
        &self,
        token: &str,
        now: OffsetDateTime,
    ) -> Result<Option<String>, ApiError> {
        self.short_term.lookup_proof(token, now).await
    }

    /// Claims the proof's single submission, retaining the subject for lookups.
    ///
    /// # Errors
    ///
    /// Returns `service_unavailable` when the shared short-term backend is
    /// unavailable.
    pub async fn consume_proof(
        &self,
        token: &str,
        now: OffsetDateTime,
    ) -> Result<Option<String>, ApiError> {
        self.short_term.consume_proof(token, now).await
    }

    /// Creates a login challenge and returns its token.
    ///
    /// # Errors
    ///
    /// Returns `internal_error` on RNG failure or `service_unavailable` when the
    /// shared short-term backend is unavailable.
    pub async fn create_challenge(
        &self,
        subject: &str,
        purpose: ChallengePurpose,
        binding_required: bool,
        expires_at: OffsetDateTime,
    ) -> Result<String, ApiError> {
        self.short_term
            .create_challenge(subject, purpose, binding_required, expires_at)
            .await
    }

    /// Returns or creates the temporary binding secret for a valid challenge.
    ///
    /// # Errors
    ///
    /// Returns `internal_error` on RNG failure or `service_unavailable` when the
    /// shared short-term backend is unavailable.
    pub async fn get_or_create_temp_secret(
        &self,
        challenge: &str,
        now: OffsetDateTime,
    ) -> Result<Option<TotpSecret>, ApiError> {
        self.short_term
            .get_or_create_temp_secret(challenge, now)
            .await
    }

    // ── Sessions (SQL) ─────────────────────────────────────────────────────

    /// Creates a session and returns its credential token, public id, and CSRF token.
    ///
    /// # Errors
    ///
    /// Returns `internal_error` on RNG failure or `service_unavailable` on
    /// database failure.
    pub async fn create_session(
        &self,
        user_id: &str,
        permissions: Vec<Permission>,
        expires_at: OffsetDateTime,
    ) -> Result<(String, String, String), ApiError> {
        use laravel::db;
        let token = crate::domain::totp::random_hex(32)?;
        let public_id = crate::domain::totp::random_hex(16)?;
        let csrf_token = crate::domain::totp::random_hex(16)?;
        let codes = permission_codes(&permissions).join(",");
        let expires_at = expires_at.unix_timestamp();
        db::query!(
            "INSERT INTO admin_sessions (token, public_id, user_id, permissions, csrf_token, \
             expires_at) VALUES ({token}, {public_id}, {user_id}, {codes}, {csrf_token}, \
             {expires_at})"
        )
        .insert()
        .await
        .map_err(|_| ApiError::new(BusinessCode::ServiceUnavailable))?;
        Ok((token, public_id, csrf_token))
    }

    /// Reads an active session by its credential token.
    pub async fn session(
        &self,
        token: &str,
        now: OffsetDateTime,
    ) -> Result<Option<SessionRecord>, ApiError> {
        match self.lookup_session(token, now).await? {
            SessionLookup::Active(session) => Ok(Some(session)),
            SessionLookup::Expired | SessionLookup::Missing => Ok(None),
        }
    }

    /// Looks up a session credential. An unknown credential is [`SessionLookup::Missing`];
    /// a database failure surfaces as `service_unavailable` so the caller maps a
    /// degraded session read to `503` instead of a misleading `401`.
    ///
    /// # Errors
    ///
    /// Returns `service_unavailable` when the database is unreachable.
    pub async fn lookup_session(
        &self,
        token: &str,
        now: OffsetDateTime,
    ) -> Result<SessionLookup, ApiError> {
        use laravel::db;
        let row = db::query!(
            "SELECT token, public_id, user_id, permissions, csrf_token, expires_at FROM \
             admin_sessions WHERE token = {token}"
        )
        .select_one()
        .await
        .map_err(|_| ApiError::new(BusinessCode::ServiceUnavailable))?;
        let Some(row) = row else {
            return Ok(SessionLookup::Missing);
        };
        let expires_at: i64 = row
            .try_get::<i64>("expires_at")
            .map_err(|_| ApiError::new(BusinessCode::ServiceUnavailable))?;
        if expires_at <= now.unix_timestamp() {
            // Best-effort cleanup of the expired row; a cleanup failure does not
            // change the fact that the credential is no longer valid.
            let _ = db::query!("DELETE FROM admin_sessions WHERE token = {token}")
                .delete()
                .await;
            return Ok(SessionLookup::Expired);
        }
        Ok(SessionLookup::Active(session_row(&row)?))
    }

    /// Revokes a session by its credential token.
    ///
    /// # Errors
    ///
    /// Returns `service_unavailable` when the deletion cannot be confirmed, so
    /// the caller must not clear the client credential on a failed logout.
    pub async fn revoke_session(&self, token: &str) -> Result<(), ApiError> {
        use laravel::db;
        db::query!("DELETE FROM admin_sessions WHERE token = {token}")
            .delete()
            .await
            .map_err(|_| ApiError::new(BusinessCode::ServiceUnavailable))?;
        Ok(())
    }

    // ── Confirmations (SQL) ────────────────────────────────────────────────

    /// Issues a confirmation token bound to the issuing session.
    ///
    /// # Errors
    ///
    /// Returns `internal_error` on RNG failure or `service_unavailable` on
    /// database failure.
    pub async fn issue_confirmation(
        &self,
        session: &str,
        method: &str,
        target: &str,
        change: &str,
        revision: i64,
        expires_at: OffsetDateTime,
    ) -> Result<Confirmation, ApiError> {
        use laravel::db;
        let token = crate::domain::totp::random_hex(16)?;
        let key = confirmation_key(method, &token)?;
        let session_key = confirmation_key(method, session)?;
        let key: &str = &key;
        let session_key: &str = &session_key;
        let expires_at = expires_at.unix_timestamp();
        db::query!(
            "INSERT INTO admin_confirmations (token, session, method, target, change, revision, \
             expires_at) VALUES ({key}, {session_key}, {method}, {target}, {change}, {revision}, \
             {expires_at})"
        )
        .insert()
        .await
        .map_err(|_| ApiError::new(BusinessCode::ServiceUnavailable))?;
        Ok(Confirmation {
            token,
            expires_at: OffsetDateTime::from_unix_timestamp(expires_at)
                .unwrap_or(OffsetDateTime::UNIX_EPOCH),
            session: session.to_owned(),
            method: method.to_owned(),
            target: target.to_owned(),
            change: change.to_owned(),
            revision,
        })
    }

    // ── Helpers ────────────────────────────────────────────────────────────

    async fn role_ids_for(&self, user_id: &str) -> Result<Vec<String>, ApiError> {
        use laravel::db;
        let rows = db::query!("SELECT role_id FROM user_roles WHERE user_id = {user_id}")
            .select()
            .await
            .map_err(|_| ApiError::new(BusinessCode::ServiceUnavailable))?;
        Ok(rows
            .into_iter()
            .filter_map(|row| row.try_get::<String>("role_id").ok())
            .collect())
    }

    async fn permissions_for_role(&self, role_id: &str) -> Result<Vec<Permission>, ApiError> {
        use laravel::db;
        let rows =
            db::query!("SELECT permission_code FROM role_permissions WHERE role_id = {role_id}")
                .select()
                .await
                .map_err(|_| ApiError::new(BusinessCode::ServiceUnavailable))?;
        let mut permissions = Vec::new();
        for row in rows {
            if let Ok(code) = row.try_get::<String>("permission_code")
                && let Some(permission) = Permission::from_code(&code)
                && !permissions.contains(&permission)
            {
                permissions.push(permission);
            }
        }
        Ok(permissions)
    }

    /// Re-verifies a sensitive write's authorization inside the current
    /// database transaction: the presenting session must still exist and not be
    /// expired (locking the session row so a concurrent logout serializes
    /// against this write), it must belong to the operator, and the operator's
    /// live permission set must still contain every required permission.
    ///
    /// The transaction-scoped advisory lock acquired first is the common
    /// coordination rule shared by every authorization-using and
    /// authorization-changing write, so a concurrent role change, revocation, or
    /// grant cannot be read past by the permission query below.
    ///
    /// # Errors
    ///
    /// Returns `unauthenticated`, `session_expired`, `permission_denied`, or
    /// `service_unavailable`.
    async fn authorize(&self, auth: &WriteAuth<'_>, now: OffsetDateTime) -> Result<(), ApiError> {
        self.lock_sensitive_write().await?;
        self.authorize_locked(auth, now).await
    }

    async fn authorize_locked(
        &self,
        auth: &WriteAuth<'_>,
        now: OffsetDateTime,
    ) -> Result<(), ApiError> {
        use laravel::db;
        let now_unix = now.unix_timestamp();
        let row = db::query!(
            "SELECT user_id FROM admin_sessions WHERE token = {auth.session_token} AND expires_at \
             > {now_unix} FOR UPDATE"
        )
        .use_write_connection()
        .select_one()
        .await
        .map_err(|_| ApiError::new(BusinessCode::ServiceUnavailable))?;
        let Some(row) = row else {
            return Err(ApiError::new(BusinessCode::Unauthenticated));
        };
        let user_id: String = row
            .try_get::<String>("user_id")
            .map_err(|_| ApiError::new(BusinessCode::ServiceUnavailable))?;
        if user_id != auth.operator_user_id {
            return Err(ApiError::new(BusinessCode::Unauthenticated));
        }
        let permissions = self.permissions_for_user(&user_id).await?;
        if !auth
            .required
            .iter()
            .all(|permission| permissions.contains(permission))
        {
            return Err(ApiError::new(BusinessCode::PermissionDenied));
        }
        Ok(())
    }

    /// Whether `operator_user_id` holds every permission `role_id` grants.
    ///
    /// # Errors
    ///
    /// Returns `service_unavailable` when either permission set cannot be read.
    async fn grantable(&self, operator_user_id: &str, role_id: &str) -> Result<bool, ApiError> {
        let operator_permissions = self.permissions_for_user(operator_user_id).await?;
        let Some(target) = self.role(role_id).await? else {
            return Ok(false);
        };
        Ok(target
            .permissions
            .iter()
            .all(|permission| operator_permissions.contains(permission))
            && self
                .actor_grant_scope(operator_user_id)
                .await?
                .can_grant(&target))
    }

    async fn actor_grant_scope(&self, operator: &str) -> Result<ActorScope, ApiError> {
        use laravel::db;
        let ids = self.role_ids_for(operator).await?;
        let rows = db::query!(
            "SELECT grantable_role_ids, allowed_rpcs::text AS allowed_rpcs
             FROM roles JOIN user_roles ON roles.id = user_roles.role_id
             WHERE user_roles.user_id = {operator}"
        )
        .use_write_connection()
        .select()
        .await
        .map_err(|_| ApiError::new(BusinessCode::ServiceUnavailable))?;
        let scopes = rows
            .iter()
            .map(|row| scoped_ids_row(row, "grantable_role_ids"))
            .collect::<Result<Vec<_>, _>>()?;
        let rpcs = rows
            .iter()
            .map(|row| scoped_ids_row(row, "allowed_rpcs"))
            .collect::<Result<Vec<_>, _>>()?;
        Ok(ActorScope::from_roles(
            &ids,
            scopes.iter().filter_map(Option::as_deref),
            rpcs.iter().filter_map(Option::as_deref),
        ))
    }

    /// Acquires the transaction-scoped advisory lock that serializes every
    /// sensitive write. Held until the surrounding transaction commits or rolls
    /// back, so a concurrent `Review`, `AssignRole`, or `SetRolePermissions`
    /// cannot interleave its authorization read with another's change.
    ///
    /// # Errors
    ///
    /// Returns `service_unavailable` when the lock cannot be acquired, so a
    /// degraded coordination path fails closed.
    pub(crate) async fn lock_sensitive_write(&self) -> Result<(), ApiError> {
        use laravel::db;
        let _: Option<bool> =
            db::query!("SELECT pg_advisory_xact_lock({SENSITIVE_WRITE_LOCK_KEY}) IS NULL")
                .use_write_connection()
                .scalar()
                .await
                .map_err(|_| ApiError::new(BusinessCode::ServiceUnavailable))?;
        Ok(())
    }
}

/// Records a best-effort challenge-cleanup failure after a committed
/// verification. Only the numeric business code and the caller's request id are
/// emitted; the raw challenge, its Redis key, and any error detail are never
/// logged, so a cleanup failure cannot leak a credential to a subscriber.
fn log_cleanup_failure(error: &ApiError, request_id: &str) {
    tracing::warn!(
        error_code = error.business_code(),
        request_id,
        "challenge cleanup after commit failed; single use is still enforced by the database \
         consumption marker"
    );
}

/// Recovers the domain [`ApiError`] a transaction callback returned (wrapped in
/// a [`laravel::Error`] by `db::transaction`), or maps any other failure — a
/// database or transport error — to `service_unavailable` so it fails closed.
fn recover_api_error(error: &laravel::Error) -> ApiError {
    error
        .downcast_ref::<ApiError>()
        .cloned()
        .unwrap_or_else(|| ApiError::new(BusinessCode::ServiceUnavailable))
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

/// Decodes a user row and attaches its role ids.
fn user_row(row: &laravel::db::AnyRow, role_ids: &[String]) -> Result<UserRecord, ApiError> {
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
    let revision: i64 = row
        .try_get::<i64>("revision")
        .map_err(|_| ApiError::new(BusinessCode::ServiceUnavailable))?;
    let last_login_unix: Option<i64> = row
        .try_get("last_login_at")
        .map_err(|_| ApiError::new(BusinessCode::ServiceUnavailable))?;
    Ok(UserRecord {
        last_login_at: last_login_unix
            .map(OffsetDateTime::from_unix_timestamp)
            .transpose()
            .map_err(|_| ApiError::internal())?,
        department_id: row
            .try_get("department_id")
            .map_err(|_| ApiError::new(BusinessCode::ServiceUnavailable))?,
        id,
        subject,
        display_name,
        status,
        role_ids: role_ids.to_vec(),
        revision,
    })
}

/// Decodes a session row into its record.
fn session_row(row: &laravel::db::AnyRow) -> Result<SessionRecord, ApiError> {
    let token: String = row
        .try_get::<String>("token")
        .map_err(|_| ApiError::new(BusinessCode::ServiceUnavailable))?;
    let public_id: String = row
        .try_get::<String>("public_id")
        .map_err(|_| ApiError::new(BusinessCode::ServiceUnavailable))?;
    let user_id: String = row
        .try_get::<String>("user_id")
        .map_err(|_| ApiError::new(BusinessCode::ServiceUnavailable))?;
    let permissions: String = row
        .try_get::<String>("permissions")
        .map_err(|_| ApiError::new(BusinessCode::ServiceUnavailable))?;
    let csrf_token: String = row
        .try_get::<String>("csrf_token")
        .map_err(|_| ApiError::new(BusinessCode::ServiceUnavailable))?;
    let expires_at: i64 = row
        .try_get::<i64>("expires_at")
        .map_err(|_| ApiError::new(BusinessCode::ServiceUnavailable))?;
    Ok(SessionRecord {
        token,
        public_id,
        user_id,
        permissions: permissions
            .split(',')
            .filter(|code| !code.is_empty())
            .filter_map(Permission::from_code)
            .collect(),
        expires_at: OffsetDateTime::from_unix_timestamp(expires_at)
            .unwrap_or(OffsetDateTime::UNIX_EPOCH),
        csrf_token,
    })
}

/// Maps a permission slice to its code list in display order.
fn permission_codes(permissions: &[Permission]) -> Vec<String> {
    Permission::all()
        .into_iter()
        .filter(|permission| permissions.contains(permission))
        .map(|permission| permission.code().to_owned())
        .collect()
}

/// Whether a query returning `limit + 1` rows has a next page, and the page rows.
fn trim_page<T>(rows: Vec<T>, page_size: usize) -> (bool, Vec<T>) {
    let has_more = rows.len() > page_size;
    let rows = rows.into_iter().take(page_size).collect();
    (has_more, rows)
}

/// The next opaque cursor, empty on the last page.
fn cursor(offset: usize, page_size: usize, has_more: bool) -> String {
    if has_more {
        offset.saturating_add(page_size).to_string()
    } else {
        String::new()
    }
}

fn scoped_ids_row(
    row: &laravel::db::AnyRow,
    column: &str,
) -> Result<Option<Vec<String>>, ApiError> {
    let raw = row
        .try_get::<Option<String>>(column)
        .map_err(|_| ApiError::new(BusinessCode::ServiceUnavailable))?;
    raw.as_deref()
        .map(serde_json::from_str)
        .transpose()
        .map_err(|_| ApiError::new(BusinessCode::ServiceUnavailable))
}

#[cfg(test)]
mod tests {
    // Test code may use `expect`/`unwrap` to surface assertion failures and a
    // single shared buffer for the tracing capture.
    #![allow(clippy::expect_used, clippy::unwrap_used, reason = "test assertions")]

    use std::sync::{Arc, Mutex};

    use tracing_subscriber::fmt::MakeWriter;

    use super::*;

    /// A `std::io::Write` sink shared with the test, capturing formatted events.
    #[derive(Clone, Default)]
    struct Shared(Arc<Mutex<Vec<u8>>>);

    impl std::io::Write for Shared {
        fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
            self.0
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .extend_from_slice(buf);
            Ok(buf.len())
        }

        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }

    impl MakeWriter<'_> for Shared {
        type Writer = Shared;

        fn make_writer(&self) -> Self::Writer {
            self.clone()
        }
    }

    #[test]
    fn test_should_log_cleanup_failure_without_credentials() {
        let shared = Shared::default();
        let subscriber = tracing_subscriber::fmt()
            .with_writer(shared.clone())
            .finish();
        let raw_challenge = "a-raw-challenge-token-that-must-not-be-logged";

        tracing::subscriber::with_default(subscriber, || {
            // The cleanup-failure path must never receive the challenge; it only
            // correlates by request id and the numeric business code.
            log_cleanup_failure(&ApiError::new(BusinessCode::ServiceUnavailable), "req-123");
        });

        let output = String::from_utf8(
            shared
                .0
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .clone(),
        )
        .expect("utf-8 capture");
        assert!(
            output.contains("req-123"),
            "must correlate by request id: {output}"
        );
        assert!(
            output.contains("50301"),
            "must record the numeric code: {output}"
        );
        assert!(
            !output.contains(raw_challenge),
            "must never log a challenge: {output}"
        );
        assert!(
            !output.contains("challenge="),
            "must not emit a `challenge` field: {output}"
        );
    }
}

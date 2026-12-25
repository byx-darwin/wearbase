//! PostgreSQL IAM transactions. Errors fail closed on database failure.

mod menu_rules;
mod user_directory;

use time::OffsetDateTime;

use crate::{
    domain::{ApiError, BusinessCode, Permission},
    modules::{
        audit::domain::AuditWrite,
        iam::{
            role_grants::{self, ActorScope, GrantScopeChange},
            step_up::{
                RoleAssignment, RolePermissionsChange, STEP_UP_OPERATIONS, StepUpAction,
                StepUpPolicy,
            },
        },
    },
    sql_store::{SqlStore, cursor, recover_api_error, trim_page},
    store::{
        PreviewOutcome, RolePage, RoleRecord, SensitiveWrite, UserPage, UserRecord, WriteAuth,
    },
};

impl SqlStore {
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
            self.consume_sensitive_write(write).await?;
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
            self.consume_sensitive_write(write).await?;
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

    pub(crate) async fn revoke_scoped_recipient_sessions(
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
            "SELECT ttl_seconds, revision FROM admin_step_up_policies WHERE operation = {name}"
        )
        .use_write_connection()
        .select_one()
        .await
        .map_err(unavailable)?
        .ok_or_else(|| ApiError::new(BusinessCode::ServiceUnavailable))?;
        Ok(StepUpPolicy {
            operation,
            // Existing deployments may have enabled policies. They no longer apply.
            required: false,
            ttl_seconds: row
                .try_get("ttl_seconds")
                .map_err(|_| ApiError::new(BusinessCode::ServiceUnavailable))?,
            revision: row
                .try_get("revision")
                .map_err(|_| ApiError::new(BusinessCode::ServiceUnavailable))?,
        })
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

    pub(crate) async fn grantable(
        &self,
        operator_user_id: &str,
        role_id: &str,
    ) -> Result<bool, ApiError> {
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

    pub(crate) async fn actor_grant_scope(&self, operator: &str) -> Result<ActorScope, ApiError> {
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

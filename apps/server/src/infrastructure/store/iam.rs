//! Store dispatch and in-memory behavior for IAM.

use super::{
    ApiError, AuditWrite, BusinessCode, GrantScopeChange, MemoryStore, OffsetDateTime, Permission,
    PreviewOutcome, RoleAssignment, RolePage, RolePermissionsChange, RoleRecord,
    STEP_UP_OPERATIONS, SensitiveWrite, StepUpPolicy, Store, UserPage, UserRecord, WriteAuth,
    authorize_inner, check_role_assignment, check_role_permissions, consume_sensitive_write,
    grantable_inner, paginate, permissions_inner, read_step_up_policy, role_grants,
};

impl MemoryStore {
    /// Lists users, ordered by id, returning the requested page.
    ///
    /// `offset` is the opaque cursor decoded by the service layer; `page_size`
    /// is already bounded to server policy.
    pub async fn list_users(&self, page_size: usize, offset: usize) -> UserPage {
        let state = self.lock().await;
        let mut users: Vec<UserRecord> = state.users.values().cloned().collect();
        users.sort_by(|a, b| a.id.cmp(&b.id));
        let (users, next_token) = paginate(&users, page_size, offset);
        UserPage { users, next_token }
    }

    /// Lists roles, ordered by id, returning the requested page.
    pub async fn list_roles(&self, page_size: usize, offset: usize) -> RolePage {
        let state = self.lock().await;
        let mut roles: Vec<RoleRecord> = state.roles.values().cloned().collect();
        roles.sort_by(|a, b| a.id.cmp(&b.id));
        let (roles, next_token) = paginate(&roles, page_size, offset);
        RolePage { roles, next_token }
    }

    /// Returns the role with the given id.
    pub async fn role(&self, id: &str) -> Option<RoleRecord> {
        self.lock().await.roles.get(id).cloned()
    }

    /// Re-reads the live session, operator permissions, target revision, and
    /// current permission set, then issues a confirmation token under one lock.
    ///
    /// # Errors
    ///
    /// Returns `unauthenticated`, `permission_denied`, `not_found`,
    /// `revision_conflict`, or `service_unavailable`.
    pub(crate) async fn preview_set_role_permissions(
        &self,
        change: RolePermissionsChange<'_>,
        auth: &WriteAuth<'_>,
        expires_at: OffsetDateTime,
        now: OffsetDateTime,
    ) -> Result<PreviewOutcome, ApiError> {
        let mut state = self.lock().await;
        authorize_inner(&state, auth, now)?;
        check_role_permissions(&state, change, auth)?;
        let role = state
            .roles
            .get(change.role_id)
            .ok_or_else(|| ApiError::new(BusinessCode::NotFound))?;
        let diff = role_grants::permission_diff(role, change);
        let confirmation = state.confirmations.issue(
            auth.session_token,
            "iam.set_role_permissions",
            change.role_id,
            &change.change(),
            change.revision,
            expires_at,
        )?;
        Ok(PreviewOutcome { confirmation, diff })
    }

    /// Re-reads the live session, operator permissions, grantable role scope,
    /// target user revision, and current roles, then issues a confirmation
    /// token under one lock.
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
        let mut state = self.lock().await;
        authorize_inner(&state, auth, now)?;
        if !state.roles.contains_key(role_id) {
            return Err(ApiError::new(BusinessCode::NotFound));
        }
        if !grantable_inner(&state, auth.operator_user_id, role_id) {
            return Err(ApiError::new(BusinessCode::PermissionDenied));
        }
        let Some(user) = state.users.get(user_id).cloned() else {
            return Err(ApiError::new(BusinessCode::NotFound));
        };
        if user.revision != expected_revision {
            return Err(ApiError::new(BusinessCode::RevisionConflict));
        }
        let mut after_roles = user.role_ids.clone();
        if !after_roles.iter().any(|role| role == role_id) {
            after_roles.push(role_id.to_owned());
        }
        let confirmation = state.confirmations.issue(
            auth.session_token,
            method,
            user_id,
            change,
            expected_revision,
            expires_at,
        )?;
        Ok(PreviewOutcome {
            confirmation,
            diff: crate::domain::ConfirmationDiff {
                target: user_id.to_owned(),
                before: serde_json::json!({ "roleIds": user.role_ids }),
                after: serde_json::json!({ "roleIds": after_roles }),
            },
        })
    }

    /// Replaces a role's permission set with optimistic concurrency, atomically
    /// validating and consuming a confirmation when one is required.
    ///
    /// # Errors
    ///
    /// Returns `not_found`, `revision_conflict`, or `confirmation_required`.
    pub(crate) async fn set_role_permissions(
        &self,
        change: RolePermissionsChange<'_>,
        auth: &WriteAuth<'_>,
        write: SensitiveWrite<'_>,
    ) -> Result<RoleRecord, ApiError> {
        let mut state = self.lock().await;
        let now = write.clock.now_utc();
        let audit = write.audit;
        authorize_inner(&state, auth, now)?;
        check_role_permissions(&state, change, auth)?;
        consume_sensitive_write(&mut state, write, now)?;
        let role = state
            .roles
            .get_mut(change.role_id)
            .ok_or_else(|| ApiError::new(BusinessCode::NotFound))?;
        role.permissions = change.permissions.to_vec();
        if !matches!(change.grant_scope, GrantScopeChange::Preserve) {
            role.grantable_role_ids = change.grant_scope.resolve(None).map(<[String]>::to_vec);
        }
        let rpc_changed = change.rpc_scope.changes(role.allowed_rpcs.as_deref());
        if rpc_changed {
            role.allowed_rpcs = change.rpc_scope.resolve(None).map(<[String]>::to_vec);
        }
        role.revision = role.revision.saturating_add(1);
        let result = role.clone();
        if rpc_changed {
            let users = &state.users;
            let invalid = state
                .sessions
                .iter()
                .filter_map(|(token, session)| {
                    users
                        .get(&session.user_id)
                        .filter(|user| {
                            user.role_ids.iter().any(|id| id == change.role_id)
                                && !user.role_ids.iter().any(|id| id == role_grants::ADMIN_ROLE)
                        })
                        .map(|_| token.clone())
                })
                .collect::<Vec<_>>();
            for token in invalid {
                state.sessions.remove(&token);
            }
        }
        if let Some(event) = audit {
            state.audit.append(event);
        }
        Ok(result)
    }

    /// Returns the user with the given id.
    pub async fn user(&self, id: &str) -> Option<UserRecord> {
        self.lock().await.users.get(id).cloned()
    }

    /// Adds a role to a user, preserving existing roles, atomically validating
    /// and consuming a confirmation when one is required.
    ///
    /// The target role must stay inside the operator's grantable scope, which is
    /// re-checked here against live permissions so a privilege change between
    /// preview and commit cannot escalate the grant.
    ///
    /// # Errors
    ///
    /// Returns `not_found` for an unknown user or role, `revision_conflict` on
    /// a revision mismatch, `permission_denied` when the target role is outside
    /// the operator's permissions, or `confirmation_required`.
    pub(crate) async fn assign_role(
        &self,
        assignment: RoleAssignment<'_>,
        auth: &WriteAuth<'_>,
        write: SensitiveWrite<'_>,
    ) -> Result<UserRecord, ApiError> {
        let mut state = self.lock().await;
        let now = write.clock.now_utc();
        let audit = write.audit;
        authorize_inner(&state, auth, now)?;
        check_role_assignment(&state, assignment, auth)?;
        consume_sensitive_write(&mut state, write, now)?;
        let role_has_rpc_scope = state
            .roles
            .get(assignment.role_id)
            .is_some_and(|role| role.allowed_rpcs.is_some());
        let user = state
            .users
            .get_mut(assignment.user_id)
            .ok_or_else(|| ApiError::new(BusinessCode::NotFound))?;
        let new_assignment = !user.role_ids.iter().any(|role| role == assignment.role_id);
        if new_assignment {
            user.role_ids.push(assignment.role_id.to_owned());
            user.revision = user.revision.saturating_add(1);
        }
        let result = user.clone();
        if new_assignment
            && role_has_rpc_scope
            && !result
                .role_ids
                .iter()
                .any(|id| id == role_grants::ADMIN_ROLE)
        {
            state
                .sessions
                .retain(|_, session| session.user_id != assignment.user_id);
        }
        if let Some(event) = audit {
            state.audit.append(event);
        }
        Ok(result)
    }

    async fn list_step_up_policies(
        &self,
        auth: &WriteAuth<'_>,
        clock: &dyn crate::service::Clock,
    ) -> Result<Vec<StepUpPolicy>, ApiError> {
        let state = self.lock().await;
        authorize_inner(&state, auth, clock.now_utc())?;
        STEP_UP_OPERATIONS
            .into_iter()
            .map(|operation| read_step_up_policy(&state, operation))
            .collect()
    }

    async fn set_step_up_policy(
        &self,
        mut requested: StepUpPolicy,
        auth: &WriteAuth<'_>,
        clock: &dyn crate::service::Clock,
        audit: Option<&AuditWrite>,
    ) -> Result<StepUpPolicy, ApiError> {
        let mut state = self.lock().await;
        authorize_inner(&state, auth, clock.now_utc())?;
        let current = read_step_up_policy(&state, requested.operation)?;
        requested.revision = current.next_revision(requested.revision)?;
        state
            .step_up_policies
            .insert(requested.operation, requested);
        if let Some(event) = audit {
            state.audit.append(event);
        }
        Ok(requested)
    }

    /// Resolves a user's current effective permission set from its live role
    /// grants, so authorization never relies on a stale login snapshot.
    pub async fn permissions_for_user(&self, user_id: &str) -> Vec<Permission> {
        let state = self.lock().await;
        permissions_inner(&state, user_id)
    }
}

#[allow(
    clippy::missing_errors_doc,
    reason = "delegates forward each backend's own documented errors; the enum adds no new error \
              cases"
)]
impl Store {
    /// Lists users, ordered by id.
    pub async fn list_users(&self, page_size: usize, offset: usize) -> Result<UserPage, ApiError> {
        match self {
            Self::Memory(store) => Ok(store.list_users(page_size, offset).await),
            Self::Sql(store) => store.list_users(page_size, offset).await,
        }
    }

    /// Lists roles, ordered by id.
    pub async fn list_roles(&self, page_size: usize, offset: usize) -> Result<RolePage, ApiError> {
        match self {
            Self::Memory(store) => Ok(store.list_roles(page_size, offset).await),
            Self::Sql(store) => store.list_roles(page_size, offset).await,
        }
    }

    /// Returns the role with the given id.
    pub async fn role(&self, id: &str) -> Result<Option<RoleRecord>, ApiError> {
        match self {
            Self::Memory(store) => Ok(store.role(id).await),
            Self::Sql(store) => store.role(id).await,
        }
    }

    /// Re-reads the live authorization and target revision, then issues a
    /// confirmation token in the same backend transaction.
    pub(crate) async fn preview_set_role_permissions(
        &self,
        change: RolePermissionsChange<'_>,
        auth: &WriteAuth<'_>,
        expires_at: OffsetDateTime,
        now: OffsetDateTime,
    ) -> Result<PreviewOutcome, ApiError> {
        match self {
            Self::Memory(store) => {
                store
                    .preview_set_role_permissions(change, auth, expires_at, now)
                    .await
            }
            Self::Sql(store) => {
                store
                    .preview_set_role_permissions(change, auth, expires_at, now)
                    .await
            }
        }
    }

    /// Re-reads the live authorization, grantable scope, and target revision,
    /// then issues a confirmation token in the same backend transaction.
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
        match self {
            Self::Memory(store) => {
                store
                    .preview_assign_role(
                        user_id,
                        role_id,
                        expected_revision,
                        auth,
                        method,
                        change,
                        expires_at,
                        now,
                    )
                    .await
            }
            Self::Sql(store) => {
                store
                    .preview_assign_role(
                        user_id,
                        role_id,
                        expected_revision,
                        auth,
                        method,
                        change,
                        expires_at,
                        now,
                    )
                    .await
            }
        }
    }

    pub(crate) async fn set_role_permissions(
        &self,
        change: RolePermissionsChange<'_>,
        auth: &WriteAuth<'_>,
        write: SensitiveWrite<'_>,
    ) -> Result<RoleRecord, ApiError> {
        match self {
            Self::Memory(store) => store.set_role_permissions(change, auth, write).await,
            Self::Sql(store) => store.set_role_permissions(change, auth, write).await,
        }
    }

    /// Returns the user with the given id.
    pub async fn user(&self, id: &str) -> Result<Option<UserRecord>, ApiError> {
        match self {
            Self::Memory(store) => Ok(store.user(id).await),
            Self::Sql(store) => store.user(id).await,
        }
    }

    /// Adds a role to a user, consuming the authorization in the same write.
    pub(crate) async fn assign_role(
        &self,
        assignment: RoleAssignment<'_>,
        auth: &WriteAuth<'_>,
        write: SensitiveWrite<'_>,
    ) -> Result<UserRecord, ApiError> {
        match self {
            Self::Memory(store) => store.assign_role(assignment, auth, write).await,
            Self::Sql(store) => store.assign_role(assignment, auth, write).await,
        }
    }

    pub(crate) async fn list_step_up_policies(
        &self,
        auth: &WriteAuth<'_>,
        clock: &dyn crate::service::Clock,
    ) -> Result<Vec<StepUpPolicy>, ApiError> {
        match self {
            Self::Memory(store) => store.list_step_up_policies(auth, clock).await,
            Self::Sql(store) => store.list_step_up_policies(auth, clock).await,
        }
    }

    pub(crate) async fn set_step_up_policy(
        &self,
        requested: StepUpPolicy,
        auth: &WriteAuth<'_>,
        clock: &dyn crate::service::Clock,
        audit: Option<&AuditWrite>,
    ) -> Result<StepUpPolicy, ApiError> {
        match self {
            Self::Memory(store) => {
                store
                    .set_step_up_policy(requested, auth, clock, audit)
                    .await
            }
            Self::Sql(store) => {
                store
                    .set_step_up_policy(requested, auth, clock, audit)
                    .await
            }
        }
    }

    /// Resolves a user's live effective permissions, failing closed with
    /// `service_unavailable` when the SQL backend cannot answer.
    pub async fn permissions_for_user(&self, user_id: &str) -> Result<Vec<Permission>, ApiError> {
        match self {
            Self::Memory(store) => Ok(store.permissions_for_user(user_id).await),
            Self::Sql(store) => store.permissions_for_user(user_id).await,
        }
    }
}

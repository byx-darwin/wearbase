//! Store dispatch and in-memory behavior for admission.

use super::{
    ApiError, ApplicationListQuery, ApplicationRecord, ApplicationStatus, ApplyOutcome, AuditWrite,
    BusinessCode, ConfirmationConsume, ListedApplication, MemoryStore, OffsetDateTime,
    PreviewOutcome, ReviewDecision, ReviewOutcome, Store, WriteAuth, authorize_inner,
    ensure_new_subject, grantable_inner, provision_user,
};

impl MemoryStore {
    /// Records a pending application, or returns the existing pending record.
    ///
    /// # Errors
    ///
    /// Returns an internal error if the RNG fails.
    pub(crate) async fn apply(
        &self,
        subject: &str,
        display_name: &str,
        department_id: Option<&str>,
        now: OffsetDateTime,
    ) -> Result<ApplyOutcome, crate::domain::ApiError> {
        let mut state = self.lock().await;
        ensure_new_subject(&state, subject)?;
        if let Some(existing) = state
            .applications
            .values()
            .find(|app| app.subject == subject && app.status == ApplicationStatus::Pending)
        {
            return Ok(ApplyOutcome {
                application_id: existing.id.clone(),
                status: existing.status,
            });
        }
        if department_id.is_some_and(|id| !state.departments.contains_key(id)) {
            return Err(crate::domain::invalid("departmentId", "unknown"));
        }
        let id = crate::shared::random::random_hex(16)?;
        let application = ApplicationRecord {
            id: id.clone(),
            subject: subject.to_owned(),
            display_name: display_name.to_owned(),
            department_id: department_id.map(str::to_owned),
            status: ApplicationStatus::Pending,
            role_id: None,
            note: None,
            revision: 1,
        };
        state.submissions.push((id.clone(), now));
        state.applications.insert(id.clone(), application);
        Ok(ApplyOutcome {
            application_id: id,
            status: ApplicationStatus::Pending,
        })
    }

    /// Looks up an application by id.
    pub async fn application_by_id(&self, id: &str) -> Option<ApplicationRecord> {
        self.lock().await.applications.get(id).cloned()
    }

    /// Looks up the application owned by a subject.
    pub async fn application_by_subject(&self, subject: &str) -> Option<ApplicationRecord> {
        let state = self.lock().await;
        state
            .submissions
            .iter()
            .rev()
            .filter_map(|(id, _)| state.applications.get(id))
            .find(|app| app.subject == subject)
            .cloned()
    }

    /// Re-reads the live session, operator permissions, grantable role scope,
    /// target application lifecycle/revision, and visible before/after view,
    /// then issues a confirmation token under one lock.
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
        let mut state = self.lock().await;
        authorize_inner(&state, auth, now)?;
        let status = match decision {
            ReviewDecision::Approve => ApplicationStatus::Approved,
            ReviewDecision::Reject => ApplicationStatus::Rejected,
            ReviewDecision::Unspecified => {
                return Err(ApiError::new(BusinessCode::InvalidField));
            }
        };
        let Some(application) = state.applications.get(application_id).cloned() else {
            return Err(ApiError::new(BusinessCode::NotFound));
        };
        if application.status != ApplicationStatus::Pending {
            return Err(ApiError::new(BusinessCode::RevisionConflict));
        }
        if application.revision != expected_revision {
            return Err(ApiError::new(BusinessCode::RevisionConflict));
        }
        if decision == ReviewDecision::Approve {
            ensure_new_subject(&state, &application.subject)?;
        }
        if decision == ReviewDecision::Approve
            && let Some(role_id) = role_id
        {
            if !state.roles.contains_key(role_id) {
                return Err(ApiError::new(BusinessCode::NotFound));
            }
            if !grantable_inner(&state, auth.operator_user_id, role_id) {
                return Err(ApiError::new(BusinessCode::PermissionDenied));
            }
        }
        let confirmation = state.confirmations.issue(
            auth.session_token,
            method,
            application_id,
            change,
            expected_revision,
            expires_at,
        )?;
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
    }

    /// Applies a review decision with optimistic concurrency and, when a
    /// confirmation is required, atomically validates and consumes the token.
    ///
    /// A review is only valid from the `PENDING` state: once an application has
    /// been approved or rejected its lifecycle is terminal, and a second
    /// decision would leave the provisioned user, binding, and sessions out of
    /// step with the rejected status. The operator's grantable scope is
    /// re-checked inside the lock so a privilege change between preview and
    /// commit cannot escalate a grant.
    ///
    /// # Errors
    ///
    /// Returns `not_found` when the application is missing, `revision_conflict`
    /// when the expected revision does not match or the application has already
    /// reached a terminal state, and `permission_denied` when a granted role is
    /// outside the operator's current permissions. When a confirmation is
    /// supplied it may also return `confirmation_required`.
    #[allow(
        clippy::too_many_arguments,
        reason = "review mirrors the proto RPC signature with confirmation binding"
    )]
    async fn review(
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
        let mut state = self.lock().await;
        authorize_inner(&state, auth, now)?;
        let status = match decision {
            ReviewDecision::Approve => ApplicationStatus::Approved,
            ReviewDecision::Reject => ApplicationStatus::Rejected,
            ReviewDecision::Unspecified => {
                return Err(ApiError::new(BusinessCode::InvalidField));
            }
        };

        // Validate the target, lifecycle, and revision before consuming any
        // confirmation, so a conflict or missing resource never burns the
        // single-use token.
        let Some(application) = state.applications.get(application_id) else {
            return Err(ApiError::new(BusinessCode::NotFound));
        };
        if application.status != ApplicationStatus::Pending {
            return Err(ApiError::new(BusinessCode::RevisionConflict));
        }
        if application.revision != expected_revision {
            return Err(ApiError::new(BusinessCode::RevisionConflict));
        }
        if decision == ReviewDecision::Approve {
            ensure_new_subject(&state, &application.subject)?;
        }

        // A role granted on approval must exist and stay inside the operator's
        // grantable scope (re-checked here against live permissions).
        let role_assigned = if decision == ReviewDecision::Approve {
            if let Some(role) = role_id {
                if !state.roles.contains_key(role) {
                    return Err(ApiError::new(BusinessCode::NotFound));
                }
                if !grantable_inner(&state, auth.operator_user_id, role) {
                    return Err(ApiError::new(BusinessCode::PermissionDenied));
                }
                true
            } else {
                false
            }
        } else {
            false
        };

        if let Some(confirmation) = confirmation {
            state.confirmations.consume(
                confirmation.token,
                confirmation.session,
                confirmation.method,
                confirmation.target,
                confirmation.change,
                confirmation.revision,
                now,
            )?;
        }

        let (subject, display_name, department_id, granted, revision) = {
            let application = state
                .applications
                .get_mut(application_id)
                .ok_or_else(|| ApiError::new(BusinessCode::NotFound))?;
            application.status = status;
            application.note = note.map(str::to_owned);
            application.revision = application.revision.saturating_add(1);
            if role_assigned {
                application.role_id = role_id.map(str::to_owned);
            }
            (
                application.subject.clone(),
                application.display_name.clone(),
                application.department_id.clone(),
                application.role_id.clone(),
                application.revision,
            )
        };

        if decision == ReviewDecision::Approve {
            provision_user(
                &mut state,
                &subject,
                display_name,
                department_id,
                granted.filter(|_| role_assigned),
            );
        }

        if let Some(event) = audit {
            state.audit.append(event);
        }
        Ok(ReviewOutcome {
            status,
            role_assigned,
            revision,
        })
    }
}

#[allow(
    clippy::missing_errors_doc,
    reason = "delegates forward each backend's own documented errors; the enum adds no new error \
              cases"
)]
impl Store {
    /// Records a pending application, or returns the existing pending record.
    pub(crate) async fn apply(
        &self,
        subject: &str,
        display_name: &str,
        department_id: Option<&str>,
        now: OffsetDateTime,
    ) -> Result<ApplyOutcome, ApiError> {
        match self {
            Self::Memory(store) => store.apply(subject, display_name, department_id, now).await,
            Self::Sql(store) => store.apply(subject, display_name, department_id).await,
        }
    }

    /// Looks up an application by id.
    pub async fn application_by_id(&self, id: &str) -> Result<Option<ApplicationRecord>, ApiError> {
        match self {
            Self::Memory(store) => Ok(store.application_by_id(id).await),
            Self::Sql(store) => store.application_by_id(id).await,
        }
    }

    pub(crate) async fn list_applications(
        &self,
        query: ApplicationListQuery<'_>,
    ) -> Result<Vec<ListedApplication>, ApiError> {
        match self {
            Self::Memory(store) => {
                let state = store.lock().await;
                Ok(state
                    .submissions
                    .iter()
                    .rev()
                    .filter_map(|(id, submitted)| Some((state.applications.get(id)?, *submitted)))
                    .filter(|(app, _)| {
                        query.status.is_none_or(|status| status == app.status)
                            && (app.display_name.to_lowercase().contains(query.search)
                                || app.id.to_ascii_lowercase().contains(query.search))
                    })
                    .skip(query.offset)
                    .take(query.limit)
                    .map(|(app, submitted)| (app.clone(), Some(submitted)))
                    .collect())
            }
            Self::Sql(store) => store.list_applications(query).await,
        }
    }

    /// Looks up the most recent application owned by a subject.
    pub async fn application_by_subject(
        &self,
        subject: &str,
    ) -> Result<Option<ApplicationRecord>, ApiError> {
        match self {
            Self::Memory(store) => Ok(store.application_by_subject(subject).await),
            Self::Sql(store) => store.application_by_subject(subject).await,
        }
    }

    /// Re-reads the live authorization, grantable scope, and target lifecycle,
    /// then issues a confirmation token in the same backend transaction.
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
        match self {
            Self::Memory(store) => {
                store
                    .preview_review(
                        application_id,
                        decision,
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
                    .preview_review(
                        application_id,
                        decision,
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

    /// Applies a review decision.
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
        self.review_with_audit(
            application_id,
            decision,
            role_id,
            note,
            expected_revision,
            auth,
            confirmation,
            now,
            None,
        )
        .await
    }

    #[allow(
        clippy::too_many_arguments,
        reason = "review mirrors the proto RPC signature with confirmation binding"
    )]
    pub(crate) async fn review_with_audit(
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
        match self {
            Self::Memory(store) => {
                store
                    .review(
                        application_id,
                        decision,
                        role_id,
                        note,
                        expected_revision,
                        auth,
                        confirmation,
                        now,
                        audit,
                    )
                    .await
            }
            Self::Sql(store) => {
                store
                    .review(
                        application_id,
                        decision,
                        role_id,
                        note,
                        expected_revision,
                        auth,
                        confirmation,
                        now,
                        audit,
                    )
                    .await
            }
        }
    }
}

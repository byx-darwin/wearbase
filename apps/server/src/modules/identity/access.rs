//! Access application and review service.

use time::OffsetDateTime;

use crate::{
    domain::{ApiError, BusinessCode, FieldError, Permission},
    modules::audit::domain::AuditWrite,
    proto::admin::v1,
    service::{AppState, Principal},
    store::{ApplicationListQuery, ConfirmationConsume, WriteAuth},
};

/// Submits an access application using the proof from a completed APPLY login.
///
/// # Errors
///
/// Returns `unauthenticated` for an invalid or expired proof, `invalid_field`
/// for a blank or over-long display name, and `internal_error` on RNG failure.
pub async fn apply(
    state: &AppState,
    proof: &str,
    display_name: &str,
    now: OffsetDateTime,
) -> Result<v1::ApplyResponse, ApiError> {
    apply_in_department(state, proof, display_name, None, now).await
}

pub(crate) async fn apply_in_department(
    state: &AppState,
    proof: &str,
    display_name: &str,
    department_id: Option<&str>,
    now: OffsetDateTime,
) -> Result<v1::ApplyResponse, ApiError> {
    let display_name = validate_display_name(display_name)?;
    if let Some(id) = department_id {
        if !crate::modules::organization::domain::valid_id(id) {
            return Err(crate::domain::invalid("departmentId", "invalid"));
        }
        if state.store.lookup_proof(proof, now).await?.is_none() {
            return Err(ApiError::new(BusinessCode::Unauthenticated));
        }
        if !state.store.department_exists(id).await? {
            return Err(crate::domain::invalid("departmentId", "unknown"));
        }
    }
    let subject = state
        .store
        .consume_proof(proof, now)
        .await?
        .ok_or_else(|| ApiError::new(BusinessCode::Unauthenticated))?;

    let outcome = state
        .store
        .apply(&subject, &display_name, department_id, now)
        .await?;

    Ok(v1::ApplyResponse {
        application_id: outcome.application_id,
        status: outcome.status as i32,
    })
}

/// Reads an application by id and proof, by own proof, or by reviewer session.
///
/// # Errors
///
/// Returns `not_found` when no application matches or the caller may not view
/// it.
pub async fn get_application(
    state: &AppState,
    application_id: Option<&str>,
    proof: Option<&str>,
    principal: Option<&Principal>,
    now: OffsetDateTime,
) -> Result<v1::GetApplicationResponse, ApiError> {
    // Reviewer path: explicit id with `access:review`.
    if let (Some(id), Some(principal)) = (application_id, principal)
        && principal.can(Permission::AccessReview)
    {
        return state
            .store
            .application_by_id(id)
            .await?
            .map(|app| application_view(&app))
            .ok_or_else(|| ApiError::new(BusinessCode::NotFound));
    }

    // Applicant path: proof identifies the subject.
    if let Some(proof) = proof {
        let subject = state
            .store
            .lookup_proof(proof, now)
            .await?
            .ok_or_else(|| ApiError::new(BusinessCode::Unauthenticated))?;

        let application = if let Some(id) = application_id {
            let app = state
                .store
                .application_by_id(id)
                .await?
                .ok_or_else(|| ApiError::new(BusinessCode::NotFound))?;
            if app.subject != subject {
                return Err(ApiError::new(BusinessCode::NotFound));
            }
            app
        } else {
            state
                .store
                .application_by_subject(&subject)
                .await?
                .ok_or_else(|| ApiError::new(BusinessCode::NotFound))?
        };
        return Ok(application_view(&application));
    }

    // No proof and no reviewer privilege: nothing may be disclosed.
    Err(ApiError::new(BusinessCode::NotFound))
}

pub(crate) async fn list_applications(
    state: &AppState,
    principal: &Principal,
    request: &v1::ListAccessApplicationsRequest,
) -> Result<v1::ListAccessApplicationsResponse, ApiError> {
    if !principal.can(Permission::AccessReview) {
        return Err(ApiError::new(BusinessCode::PermissionDenied));
    }
    let invalid = |field| {
        ApiError::invalid_field(vec![FieldError {
            field,
            reason: "invalid",
        }])
    };
    let status = v1::ApplicationStatus::try_from(request.status).map_err(|_| invalid("status"))?;
    if request.search.len() > 128 || request.search.chars().any(char::is_control) {
        return Err(invalid("search"));
    }
    let limit = match request.page_size {
        0 => 20,
        1..=100 => usize::try_from(request.page_size).map_err(|_| invalid("pageSize"))?,
        _ => return Err(invalid("pageSize")),
    };
    let offset = if request.page_token.is_empty() {
        0
    } else {
        if request.page_token.len() > 6
            || !request.page_token.bytes().all(|byte| byte.is_ascii_digit())
        {
            return Err(invalid("pageToken"));
        }
        request
            .page_token
            .parse::<usize>()
            .map_err(|_| invalid("pageToken"))?
    };
    let query = ApplicationListQuery {
        status: (status != v1::ApplicationStatus::Unspecified).then_some(status),
        search: &request.search.trim().to_lowercase(),
        limit: limit + 1,
        offset,
    };
    let applications = state.store.list_applications(query).await?;
    let next_page_token = if applications.len() > limit {
        (offset + limit).to_string()
    } else {
        String::new()
    };
    let items = applications
        .into_iter()
        .take(limit)
        .map(|(application, submitted_at)| v1::AccessApplicationSummary {
            application_id: application.id,
            status: application.status as i32,
            display_name: application.display_name,
            role_id: application.role_id,
            revision: application.revision,
            submitted_at: submitted_at.map(crate::service::rfc3339),
            department_id: application.department_id,
        })
        .collect();
    Ok(v1::ListAccessApplicationsResponse {
        items,
        next_page_token,
    })
}

/// Reviews an access application.
///
/// Approving with an initial role additionally requires `user:role:assign` and
/// that the reviewer holds every permission the target role would grant, so a
/// reviewer cannot escalate beyond their own privileges.
///
/// # Errors
///
/// Returns `permission_denied`, `not_found`, `invalid_field`, `revision_conflict`,
/// or `confirmation_required` (when review confirmation is enabled and no token
/// is presented).
#[allow(
    clippy::too_many_arguments,
    reason = "review mirrors the proto RPC signature"
)]
pub async fn review(
    state: &AppState,
    principal: &Principal,
    session_token: &str,
    application_id: &str,
    decision: v1::ReviewDecision,
    role_id: Option<&str>,
    note: Option<&str>,
    expected_revision: i64,
    confirmation_token: Option<&str>,
    now: OffsetDateTime,
) -> Result<v1::ReviewResponse, ApiError> {
    review_with_audit(
        state,
        principal,
        session_token,
        &v1::ReviewRequest {
            application_id: application_id.to_owned(),
            decision: decision as i32,
            role_id: role_id.map(str::to_owned),
            note: note.map(str::to_owned),
            expected_revision,
            confirmation_token: confirmation_token.map(str::to_owned),
        },
        now,
        None,
    )
    .await
}

#[allow(
    clippy::too_many_lines,
    reason = "preview and commit share the same normalized request"
)]
pub(crate) async fn review_with_audit(
    state: &AppState,
    principal: &Principal,
    session_token: &str,
    request: &v1::ReviewRequest,
    now: OffsetDateTime,
    audit: Option<&AuditWrite>,
) -> Result<v1::ReviewResponse, ApiError> {
    let application_id = request.application_id.as_str();
    let decision = v1::ReviewDecision::try_from(request.decision).unwrap_or_default();
    let role_id = request.role_id.as_deref().filter(|value| !value.is_empty());
    let note = request.note.as_deref().filter(|value| !value.is_empty());
    let expected_revision = request.expected_revision;
    let confirmation_token = request
        .confirmation_token
        .as_deref()
        .filter(|value| !value.is_empty());
    if !principal.can(Permission::AccessReview) {
        return Err(ApiError::new(BusinessCode::PermissionDenied));
    }
    if decision == v1::ReviewDecision::Unspecified {
        return Err(ApiError::invalid_field(vec![FieldError {
            field: "decision",
            reason: "required",
        }]));
    }
    if decision == v1::ReviewDecision::Reject && role_id.is_some() {
        return Err(ApiError::invalid_field(vec![FieldError {
            field: "roleId",
            reason: "forbidden_on_reject",
        }]));
    }

    // Approve-with-role requires the assignment permission and a grantable role.
    if decision == v1::ReviewDecision::Approve
        && let Some(role_id) = role_id
    {
        if !principal.can(Permission::UserRoleAssign) {
            return Err(ApiError::new(BusinessCode::PermissionDenied));
        }
        let role = state
            .store
            .role(role_id)
            .await?
            .ok_or_else(|| ApiError::new(BusinessCode::NotFound))?;
        if role
            .permissions
            .iter()
            .any(|permission| !principal.can(*permission))
        {
            return Err(ApiError::new(BusinessCode::PermissionDenied));
        }
    }

    let change =
        canonical_review_change(application_id, decision, role_id, note, expected_revision);

    // The store re-verifies the session and these live permissions inside its
    // transaction, so a revocation between this preview and the commit is caught.
    let required: &[Permission] = if decision == v1::ReviewDecision::Approve && role_id.is_some() {
        &[Permission::AccessReview, Permission::UserRoleAssign]
    } else {
        &[Permission::AccessReview]
    };
    let auth = WriteAuth {
        session_token,
        operator_user_id: &principal.user_id,
        required,
    };

    if state.config.review_confirmation {
        if let Some(token) = confirmation_token {
            match state
                .store
                .review_with_audit(
                    application_id,
                    decision,
                    role_id,
                    note,
                    expected_revision,
                    &auth,
                    Some(ConfirmationConsume {
                        token,
                        session: session_token,
                        method: "access.review",
                        target: application_id,
                        change: &change,
                        revision: expected_revision,
                    }),
                    now,
                    audit,
                )
                .await
            {
                Ok(outcome) => return Ok(review_response(&outcome)),
                // An expired, unknown, or mismatched token writes nothing but must
                // still return a recoverable 40901 preview (B3).
                Err(err) if err.code() == BusinessCode::ConfirmationRequired => {}
                Err(err) => return Err(err),
            }
        }

        // Recovery preview (B3): re-read the live authorization, grantable
        // scope, and the target's current lifecycle/revision before issuing a
        // fresh token, so a concurrent write between the failed consumption and
        // this re-preview is reflected.
        return Err(preview_review(
            state,
            principal,
            session_token,
            application_id,
            decision,
            role_id,
            note,
            expected_revision,
            now,
        )
        .await);
    }

    let outcome = state
        .store
        .review_with_audit(
            application_id,
            decision,
            role_id,
            note,
            expected_revision,
            &auth,
            None,
            now,
            audit,
        )
        .await?;
    Ok(review_response(&outcome))
}

/// Maps a review outcome to its response.
fn review_response(outcome: &crate::store::ReviewOutcome) -> v1::ReviewResponse {
    v1::ReviewResponse {
        status: outcome.status as i32,
        role_assigned: outcome.role_assigned,
        revision: outcome.revision,
    }
}

/// Re-reads the live authorization, grantable scope, and target lifecycle
/// before issuing a fresh `confirmation_required` preview for a review (B3).
///
/// The revalidation and token issuance happen in one store transaction whose
/// first lock is the shared sensitive-write lock, so a concurrent decision
/// cannot make the returned diff or revision stale. Store errors (including
/// `service_unavailable`) are propagated unchanged.
#[allow(
    clippy::too_many_arguments,
    reason = "the recovery preview mirrors the review RPC signature"
)]
async fn preview_review(
    state: &AppState,
    principal: &Principal,
    session_token: &str,
    application_id: &str,
    decision: v1::ReviewDecision,
    role_id: Option<&str>,
    note: Option<&str>,
    expected_revision: i64,
    now: OffsetDateTime,
) -> ApiError {
    let required: &[Permission] = if decision == v1::ReviewDecision::Approve && role_id.is_some() {
        &[Permission::AccessReview, Permission::UserRoleAssign]
    } else {
        &[Permission::AccessReview]
    };
    let auth = WriteAuth {
        session_token,
        operator_user_id: &principal.user_id,
        required,
    };
    let change =
        canonical_review_change(application_id, decision, role_id, note, expected_revision);
    let expires_at = now + state.config.confirmation_ttl;
    match state
        .store
        .preview_review(
            application_id,
            decision,
            role_id,
            expected_revision,
            &auth,
            "access.review",
            &change,
            expires_at,
            now,
        )
        .await
    {
        Ok(preview) => ApiError::confirmation(
            &preview.confirmation.token,
            &crate::service::rfc3339(preview.confirmation.expires_at),
            preview.diff,
        ),
        Err(error) => error,
    }
}

/// Canonical string representation of a review change for confirmation binding.
///
/// The note is included so changing the internal note invalidates a previously
/// issued confirmation.
fn canonical_review_change(
    application_id: &str,
    decision: v1::ReviewDecision,
    role_id: Option<&str>,
    note: Option<&str>,
    revision: i64,
) -> String {
    let decision = match decision {
        v1::ReviewDecision::Approve => "APPROVE",
        v1::ReviewDecision::Reject => "REJECT",
        v1::ReviewDecision::Unspecified => "UNSPECIFIED",
    };
    format!(
        "review:{application_id}:{decision}:{}:{}:{revision}",
        role_id.unwrap_or(""),
        note.unwrap_or("")
    )
}

/// Maps an application record to its proto response view.
fn application_view(application: &crate::store::ApplicationRecord) -> v1::GetApplicationResponse {
    v1::GetApplicationResponse {
        application_id: application.id.clone(),
        department_id: application.department_id.clone(),
        status: application.status as i32,
        display_name: Some(application.display_name.clone()),
        role_id: application.role_id.clone(),
        revision: application.revision,
    }
}

/// Validates a display name: non-empty and at most 100 bytes.
fn validate_display_name(display_name: &str) -> Result<String, ApiError> {
    let trimmed = display_name.trim();
    if trimmed.is_empty() {
        return Err(ApiError::invalid_field(vec![FieldError {
            field: "displayName",
            reason: "required",
        }]));
    }
    if trimmed.len() > 100 {
        return Err(ApiError::invalid_field(vec![FieldError {
            field: "displayName",
            reason: "max_length",
        }]));
    }
    Ok(trimmed.to_owned())
}

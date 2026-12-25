//! Compatibility endpoints for v1 clients. Business writes never require TOTP.

use crate::{
    domain::{ApiError, BusinessCode, FieldError, Permission},
    modules::{
        audit::domain::AuditWrite,
        iam::step_up::{StepUpAction, StepUpPolicy},
    },
    proto::admin::v1,
    service::{AppState, Principal},
    store::WriteAuth,
};

const POLICY_PERMISSION: &[Permission] = &[Permission::SecurityPolicyManage];

pub(crate) fn write_auth<'a>(
    principal: &'a Principal,
    session_token: &'a str,
    required: &'a [Permission],
) -> WriteAuth<'a> {
    WriteAuth {
        session_token,
        operator_user_id: &principal.user_id,
        required,
    }
}

fn invalid_field(field: &'static str, reason: &'static str) -> ApiError {
    ApiError::invalid_field(vec![FieldError { field, reason }])
}

fn require(principal: &Principal, permission: Permission) -> Result<(), ApiError> {
    if principal.can(permission) {
        Ok(())
    } else {
        Err(ApiError::new(BusinessCode::PermissionDenied))
    }
}

fn policy_item(policy: StepUpPolicy) -> v1::StepUpPolicyItem {
    v1::StepUpPolicyItem {
        operation: policy.operation.wire().into(),
        required: policy.required,
        ttl_seconds: policy.ttl_seconds,
        revision: policy.revision,
    }
}

/// Reads policies for an authenticated policy manager.
///
/// # Errors
/// Returns an authorization or persistence error.
pub async fn list_step_up_policies(
    state: &AppState,
    principal: &Principal,
    session_token: &str,
) -> Result<v1::ListStepUpPoliciesResponse, ApiError> {
    require(principal, Permission::SecurityPolicyManage)?;
    let auth = write_auth(principal, session_token, POLICY_PERMISSION);
    let items = state
        .store
        .list_step_up_policies(&auth, state.clock.as_ref())
        .await?
        .into_iter()
        .map(policy_item)
        .collect();
    Ok(v1::ListStepUpPoliciesResponse { items })
}

/// Saves one policy with optimistic concurrency.
///
/// # Errors
/// Rejects unauthorized callers, unknown operations, invalid lifetimes and stale revisions.
pub async fn set_step_up_policy(
    state: &AppState,
    principal: &Principal,
    session_token: &str,
    request: &v1::SetStepUpPolicyRequest,
) -> Result<v1::StepUpPolicyItem, ApiError> {
    set_step_up_policy_with_audit(state, principal, session_token, request, None).await
}

pub(crate) async fn set_step_up_policy_with_audit(
    state: &AppState,
    principal: &Principal,
    session_token: &str,
    request: &v1::SetStepUpPolicyRequest,
    audit: Option<&AuditWrite>,
) -> Result<v1::StepUpPolicyItem, ApiError> {
    require(principal, Permission::SecurityPolicyManage)?;
    let operation = StepUpAction::from_wire(request.operation)
        .ok_or_else(|| invalid_field("operation", "invalid"))?;
    let required = request
        .required
        .ok_or_else(|| invalid_field("required", "required"))?;
    if required {
        return Err(invalid_field("required", "step_up_disabled"));
    }
    if !(30..=600).contains(&request.ttl_seconds) {
        return Err(invalid_field("ttlSeconds", "out_of_range"));
    }
    if request.expected_revision < 1 {
        return Err(invalid_field("expectedRevision", "invalid"));
    }
    let auth = write_auth(principal, session_token, POLICY_PERMISSION);
    state
        .store
        .set_step_up_policy(
            StepUpPolicy {
                operation,
                required,
                ttl_seconds: request.ttl_seconds,
                revision: request.expected_revision,
            },
            &auth,
            state.clock.as_ref(),
            audit,
        )
        .await
        .map(policy_item)
}

/// Retired v1 RPC. Never inspect a login code or issue operation grants.
///
/// # Errors
/// Always returns the existing disabled-policy error.
pub fn verify_step_up(
    _state: &AppState,
    _principal: &Principal,
    _session_token: &str,
    _request: &v1::VerifyStepUpRequest,
) -> Result<v1::VerifyStepUpResponse, ApiError> {
    Err(invalid_field("operation", "step_up_disabled"))
}

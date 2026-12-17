//! Configures sensitive-operation verification and issues single-use grants.

use super::{AppState, Principal, iam, rfc3339};
use crate::{
    domain::{
        ApiError, BusinessCode, FieldError, Permission,
        audit::AuditWrite,
        step_up::{StepUpAction, StepUpPolicy, StepUpTarget},
    },
    proto::admin::v1,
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

/// Verifies an enrolled authenticator for exactly one protected operation.
///
/// # Errors
/// Rejects malformed operations, missing permissions, stale revisions and
/// invalid, expired or previously used TOTP codes.
pub async fn verify_step_up(
    state: &AppState,
    principal: &Principal,
    session_token: &str,
    request: &v1::VerifyStepUpRequest,
) -> Result<v1::VerifyStepUpResponse, ApiError> {
    let permissions;
    let target = match (
        &request.assign_role,
        &request.set_role_permissions,
        &request.integration_config,
    ) {
        (Some(input), None, None) => {
            require(principal, Permission::UserRoleAssign)?;
            StepUpTarget::AssignRole(iam::role_assignment(
                &input.user_id,
                &input.role_id,
                input.expected_revision,
            )?)
        }
        (None, Some(input), None) => {
            require(principal, Permission::RolePermissionWrite)?;
            permissions = iam::parse_role_permissions(&input.role_id, &input.permissions)?;
            StepUpTarget::SetRolePermissions(iam::role_permissions_change(
                &input.role_id,
                &permissions,
                input.expected_revision,
                input.grant_scope.as_ref(),
                input.rpc_scope.as_ref(),
            )?)
        }
        (None, None, Some(input)) => {
            let connection = crate::domain::integration::ManagedConnection::from_inputs(
                input.storage_connection.as_ref(),
                input.smtp_connection.as_ref(),
            )?;
            let change = crate::domain::integration::IntegrationChange::new(
                input.provider,
                &input.credential_ref,
                input.expected_revision,
                connection,
            )?;
            let required = [change.action.permission()];
            require(principal, change.action.permission())?;
            let auth = write_auth(principal, session_token, &required);
            super::integration::prepare_config_change(state, &auth, change, connection).await?;
            StepUpTarget::IntegrationConfig(change)
        }
        _ => return Err(invalid_field("operation", "exactly_one_required")),
    };
    if request.code.len() != 6 || !request.code.bytes().all(|byte| byte.is_ascii_digit()) {
        return Err(crate::domain::totp::Check::StepUp.reject(state.now(), "malformed"));
    }
    let required = [target.operation().permission()];
    let auth = write_auth(principal, session_token, &required);
    let grant = state
        .store
        .verify_step_up(target, &auth, &request.code, state.clock.as_ref())
        .await?;
    Ok(v1::VerifyStepUpResponse {
        step_up_token: grant.token,
        expires_at: rfc3339(grant.expires_at),
    })
}

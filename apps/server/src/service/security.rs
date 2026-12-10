//! Verifies an enrolled authenticator for one sensitive operation.

use time::Duration;

use super::{AppState, Principal, iam, rfc3339};
use crate::{
    domain::{ApiError, BusinessCode, FieldError, Permission},
    proto::admin::v1,
};

const STEP_UP_TTL: Duration = Duration::minutes(2);

/// Verifies and records a one-time grant for the specified role assignment.
///
/// # Errors
///
/// Rejects malformed operations, missing permissions, stale revisions and
/// invalid, expired or previously used TOTP codes.
pub async fn verify_step_up(
    state: &AppState,
    principal: &Principal,
    session_token: &str,
    request: &v1::VerifyStepUpRequest,
) -> Result<v1::VerifyStepUpResponse, ApiError> {
    if !principal.can(Permission::UserRoleAssign) {
        return Err(ApiError::new(BusinessCode::PermissionDenied));
    }
    let input = request.assign_role.as_ref().ok_or_else(|| {
        ApiError::invalid_field(vec![FieldError {
            field: "assignRole",
            reason: "required",
        }])
    })?;
    let assignment = iam::role_assignment(&input.user_id, &input.role_id, input.expected_revision)?;
    if request.code.len() != 6 || !request.code.bytes().all(|byte| byte.is_ascii_digit()) {
        return Err(ApiError::new(BusinessCode::InvalidTotpCode));
    }
    let auth = iam::role_assignment_auth(principal, session_token);
    let grant = state
        .store
        .verify_role_step_up(
            assignment,
            &auth,
            &request.code,
            state.clock.as_ref(),
            STEP_UP_TTL,
        )
        .await?;
    Ok(v1::VerifyStepUpResponse {
        step_up_token: grant.token,
        expires_at: rfc3339(grant.expires_at),
    })
}

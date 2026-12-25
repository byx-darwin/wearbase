//! Legacy v1 policy metadata and exact inputs for role confirmation.

use crate::{
    domain::{ApiError, BusinessCode, Permission},
    modules::iam::role_grants::GrantScopeChange,
    proto::admin::v1::StepUpOperation,
};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub(crate) enum StepUpAction {
    AssignRole,
    SetRolePermissions,
    SetOssConfig,
    SetCosConfig,
    SetAwsSmsConfig,
    SetAmazonSesConfig,
    SetAliyunSmsConfig,
    SetTencentSmsConfig,
    SetSmtpConfig,
}

pub(crate) const STEP_UP_OPERATIONS: [StepUpAction; 9] = [
    StepUpAction::AssignRole,
    StepUpAction::SetRolePermissions,
    StepUpAction::SetOssConfig,
    StepUpAction::SetCosConfig,
    StepUpAction::SetAwsSmsConfig,
    StepUpAction::SetAmazonSesConfig,
    StepUpAction::SetAliyunSmsConfig,
    StepUpAction::SetTencentSmsConfig,
    StepUpAction::SetSmtpConfig,
];

impl StepUpAction {
    pub(crate) fn from_wire(operation: i32) -> Option<Self> {
        match StepUpOperation::try_from(operation).ok()? {
            StepUpOperation::AssignRole => Some(Self::AssignRole),
            StepUpOperation::SetRolePermissions => Some(Self::SetRolePermissions),
            StepUpOperation::SetOssConfig => Some(Self::SetOssConfig),
            StepUpOperation::SetCosConfig => Some(Self::SetCosConfig),
            StepUpOperation::SetAwsSmsConfig => Some(Self::SetAwsSmsConfig),
            StepUpOperation::SetAmazonSesConfig => Some(Self::SetAmazonSesConfig),
            StepUpOperation::SetAliyunSmsConfig => Some(Self::SetAliyunSmsConfig),
            StepUpOperation::SetTencentSmsConfig => Some(Self::SetTencentSmsConfig),
            StepUpOperation::SetSmtpConfig => Some(Self::SetSmtpConfig),
            StepUpOperation::Unspecified => None,
        }
    }

    pub(crate) fn wire(self) -> StepUpOperation {
        match self {
            Self::AssignRole => StepUpOperation::AssignRole,
            Self::SetRolePermissions => StepUpOperation::SetRolePermissions,
            Self::SetOssConfig => StepUpOperation::SetOssConfig,
            Self::SetCosConfig => StepUpOperation::SetCosConfig,
            Self::SetAwsSmsConfig => StepUpOperation::SetAwsSmsConfig,
            Self::SetAmazonSesConfig => StepUpOperation::SetAmazonSesConfig,
            Self::SetAliyunSmsConfig => StepUpOperation::SetAliyunSmsConfig,
            Self::SetTencentSmsConfig => StepUpOperation::SetTencentSmsConfig,
            Self::SetSmtpConfig => StepUpOperation::SetSmtpConfig,
        }
    }
}

#[derive(Debug, Clone, Copy)]
pub(crate) struct StepUpPolicy {
    pub(crate) operation: StepUpAction,
    pub(crate) required: bool,
    pub(crate) ttl_seconds: i32,
    pub(crate) revision: i64,
}

impl StepUpPolicy {
    pub(crate) const fn initial(operation: StepUpAction) -> Self {
        Self {
            operation,
            required: false,
            ttl_seconds: 120,
            revision: 1,
        }
    }

    pub(crate) fn next_revision(self, expected: i64) -> Result<i64, ApiError> {
        if self.revision != expected {
            return Err(ApiError::new(BusinessCode::RevisionConflict));
        }
        expected
            .checked_add(1)
            .ok_or_else(|| ApiError::new(BusinessCode::InternalError))
    }
}

/// Exact inputs to a user's role assignment.
#[derive(Debug, Clone, Copy)]
pub(crate) struct RoleAssignment<'a> {
    pub(crate) user_id: &'a str,
    pub(crate) role_id: &'a str,
    pub(crate) revision: i64,
}

impl RoleAssignment<'_> {
    pub(crate) fn change(self) -> String {
        format!(
            "assign_role:{}:{}:{}",
            self.user_id, self.role_id, self.revision
        )
    }
}

#[derive(Debug, Clone, Copy)]
pub(crate) struct RolePermissionsChange<'a> {
    pub(crate) role_id: &'a str,
    pub(crate) permissions: &'a [Permission],
    pub(crate) revision: i64,
    pub(crate) grant_scope: GrantScopeChange<'a>,
    pub(crate) rpc_scope: GrantScopeChange<'a>,
}

impl RolePermissionsChange<'_> {
    pub(crate) fn change(self) -> String {
        let mut codes: Vec<&str> = self
            .permissions
            .iter()
            .map(|permission| permission.code())
            .collect();
        codes.sort_unstable();
        let mut change = format!(
            "set_role_permissions:{}:{}:{}",
            self.role_id,
            codes.join(","),
            self.revision
        );
        self.grant_scope.append_binding("grant_scope", &mut change);
        self.rpc_scope.append_binding("rpc_scope", &mut change);
        change
    }

    // Delegation of restricted privileges requires holding the same privilege.
    pub(crate) fn check_restricted_permissions(
        self,
        before: &[Permission],
        operator: &[Permission],
    ) -> Result<(), ApiError> {
        for permission in [
            Permission::SecurityPolicyManage,
            Permission::AuditRead,
            Permission::RateLimitManage,
        ]
        .into_iter()
        .chain(Permission::INTEGRATION)
        .chain(Permission::OBSERVABILITY)
        {
            let requested = self.permissions.contains(&permission);
            if (self.role_id == "admin" && !requested)
                || (!operator.contains(&permission) && before.contains(&permission) != requested)
            {
                return Err(ApiError::new(BusinessCode::PermissionDenied));
            }
        }
        Ok(())
    }
}

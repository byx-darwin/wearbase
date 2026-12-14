//! Operation policy and the exact change covered by a verification grant.

use crate::{
    domain::{
        ApiError, BusinessCode, FieldError, Permission, integration::IntegrationChange,
        role_grants::GrantScopeChange,
    },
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

    pub(crate) fn permission(self) -> Permission {
        match self {
            Self::AssignRole => Permission::UserRoleAssign,
            Self::SetRolePermissions => Permission::RolePermissionWrite,
            Self::SetOssConfig | Self::SetCosConfig => Permission::StorageConfigure,
            Self::SetAwsSmsConfig
            | Self::SetAmazonSesConfig
            | Self::SetAliyunSmsConfig
            | Self::SetTencentSmsConfig
            | Self::SetSmtpConfig => Permission::NotificationConfigure,
        }
    }

    pub(crate) fn grant_method(self) -> &'static str {
        match self {
            Self::AssignRole => "step_up.iam.assign_role",
            Self::SetRolePermissions => "step_up.iam.set_role_permissions",
            Self::SetOssConfig => "step_up.storage.oss.config",
            Self::SetCosConfig => "step_up.storage.cos.config",
            Self::SetAwsSmsConfig => "step_up.notification.aws_sms.config",
            Self::SetAmazonSesConfig => "step_up.notification.amazon_ses.config",
            Self::SetAliyunSmsConfig => "step_up.notification.aliyun_sms.config",
            Self::SetTencentSmsConfig => "step_up.notification.tencent_sms.config",
            Self::SetSmtpConfig => "step_up.notification.smtp.config",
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
            required: true,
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

    pub(crate) fn verify_enabled(self) -> Result<(), ApiError> {
        if self.required {
            return Ok(());
        }
        Err(ApiError::invalid_field(vec![FieldError {
            field: "operation",
            reason: "step_up_disabled",
        }]))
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

#[derive(Debug, Clone, Copy)]
pub(crate) enum StepUpTarget<'a> {
    AssignRole(RoleAssignment<'a>),
    SetRolePermissions(RolePermissionsChange<'a>),
    IntegrationConfig(IntegrationChange<'a>),
}

impl<'a> StepUpTarget<'a> {
    pub(crate) fn operation(self) -> StepUpAction {
        match self {
            Self::AssignRole(_) => StepUpAction::AssignRole,
            Self::SetRolePermissions(_) => StepUpAction::SetRolePermissions,
            Self::IntegrationConfig(change) => change.action,
        }
    }

    pub(crate) fn target(self) -> &'a str {
        match self {
            Self::AssignRole(change) => change.user_id,
            Self::SetRolePermissions(change) => change.role_id,
            Self::IntegrationConfig(change) => change.provider.as_str_name(),
        }
    }

    pub(crate) fn revision(self) -> i64 {
        match self {
            Self::AssignRole(change) => change.revision,
            Self::SetRolePermissions(change) => change.revision,
            Self::IntegrationConfig(change) => change.revision,
        }
    }

    pub(crate) fn grant_change(self, policy: StepUpPolicy) -> String {
        let change = match self {
            Self::AssignRole(assignment) => assignment.change(),
            Self::SetRolePermissions(edit) => edit.change(),
            Self::IntegrationConfig(edit) => {
                let mut value = format!(
                    "{}:{}:{}",
                    edit.provider.as_str_name(),
                    edit.credential_ref,
                    edit.revision
                );
                if let Some(digest) = edit.connection_digest {
                    value.push(':');
                    value.push_str(&hex::encode(digest));
                }
                value
            }
        };
        format!("{}:{change}", policy.revision)
    }
}

//! Exact inputs for role confirmation and restricted grants.

use crate::{
    domain::{ApiError, BusinessCode, Permission},
    modules::iam::role_grants::GrantScopeChange,
};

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
        for permission in [Permission::AuditRead, Permission::RateLimitManage]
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

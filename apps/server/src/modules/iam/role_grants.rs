//! Bounds role delegation independently of the permissions a role grants.

use std::{collections::HashSet, fmt::Write as _};

use crate::{
    domain::{ApiError, BusinessCode, ConfirmationDiff, FieldError, Permission},
    modules::iam::role_change::RolePermissionsChange,
    proto::admin::v1,
    store::RoleRecord,
};

pub(crate) const ADMIN_ROLE: &str = "admin";
const MAX_GRANTABLE_ROLES: usize = 100;

#[derive(Debug, Clone, Copy)]
pub(crate) enum GrantScopeChange<'a> {
    Preserve,
    Inherit,
    Limit(&'a [String]),
}

impl<'a> GrantScopeChange<'a> {
    pub(crate) fn parse(input: Option<&'a v1::RoleGrantScope>) -> Result<Self, ApiError> {
        let Some(input) = input else {
            return Ok(Self::Preserve);
        };
        let ids = &input.role_ids;
        if input.inherited && ids.is_empty() {
            return Ok(Self::Inherit);
        }
        if input.inherited || ids.len() > MAX_GRANTABLE_ROLES {
            return Err(invalid("invalid"));
        }
        let mut unique = HashSet::new();
        if ids.iter().any(|id| {
            id == ADMIN_ROLE
                || !crate::modules::iam::service::valid_role_id(id)
                || !unique.insert(id)
        }) {
            return Err(invalid("invalid"));
        }
        Ok(Self::Limit(ids))
    }

    pub(crate) fn parse_rpcs(input: Option<&'a v1::RoleRpcScope>) -> Result<Self, ApiError> {
        let Some(input) = input else {
            return Ok(Self::Preserve);
        };
        let ids = &input.rpc_names;
        if input.inherited && ids.is_empty() {
            return Ok(Self::Inherit);
        }
        let mut unique = HashSet::new();
        if input.inherited
            || ids.len() > MAX_GRANTABLE_ROLES
            || ids.iter().any(|id| {
                id.len() > 128
                    || !unique.insert(id)
                    || !crate::modules::quota::domain::Endpoint::parse(id)
                        .is_some_and(crate::modules::quota::domain::Endpoint::role_scoped)
            })
        {
            return Err(ApiError::invalid_field(vec![FieldError {
                field: "rpcScope",
                reason: "invalid",
            }]));
        }
        Ok(Self::Limit(ids))
    }

    pub(crate) fn changes(self, current: Option<&[String]>) -> bool {
        match self {
            Self::Preserve => false,
            Self::Inherit => current.is_some(),
            Self::Limit(next) => current.is_none_or(|previous| {
                previous.len() != next.len() || !next.iter().all(|item| previous.contains(item))
            }),
        }
    }

    pub(crate) fn append_binding(self, label: &str, change: &mut String) {
        match self {
            Self::Preserve => {}
            Self::Inherit => {
                let _ = write!(change, ":{label}:inherit");
            }
            Self::Limit(ids) => {
                let mut canonical = ids.iter().map(String::as_str).collect::<Vec<_>>();
                canonical.sort_unstable();
                let _ = write!(change, ":{label}:limit:{}", canonical.join(","));
            }
        }
    }

    pub(crate) fn resolve(self, current: Option<&'a [String]>) -> Option<&'a [String]> {
        match self {
            Self::Preserve => current,
            Self::Inherit => None,
            Self::Limit(ids) => Some(ids),
        }
    }
}

pub(crate) fn scope_view(ids: Option<&[String]>) -> Option<v1::RoleGrantScope> {
    ids.map(|ids| v1::RoleGrantScope {
        role_ids: ids.to_vec(),
        inherited: false,
    })
}

pub(crate) fn rpc_scope_view(ids: Option<&[String]>) -> Option<v1::RoleRpcScope> {
    ids.map(|ids| v1::RoleRpcScope {
        rpc_names: ids.to_vec(),
        inherited: false,
    })
}

pub(crate) fn invalid(reason: &'static str) -> ApiError {
    ApiError::invalid_field(vec![FieldError {
        field: "grantScope",
        reason,
    }])
}

pub(crate) struct ActorScope {
    is_admin: bool,
    ids: Option<HashSet<String>>,
    rpcs: Option<HashSet<String>>,
}

impl ActorScope {
    pub(crate) fn from_roles<'a>(
        ids: &[String],
        scopes: impl Iterator<Item = &'a [String]>,
        rpc_lists: impl Iterator<Item = &'a [String]>,
    ) -> Self {
        fn union<'a>(lists: impl Iterator<Item = &'a [String]>) -> Option<HashSet<String>> {
            let mut lists = lists.peekable();
            lists
                .peek()
                .is_some()
                .then(|| lists.flatten().cloned().collect())
        }
        Self {
            is_admin: ids.iter().any(|id| id == ADMIN_ROLE),
            ids: union(scopes),
            rpcs: union(rpc_lists),
        }
    }

    pub(crate) fn allows_rpc(&self, name: &str) -> bool {
        self.is_admin || self.rpcs.as_ref().is_none_or(|rpcs| rpcs.contains(name))
    }

    pub(crate) fn can_grant(&self, target: &RoleRecord) -> bool {
        if self.is_admin {
            return true;
        }
        if target.id == ADMIN_ROLE {
            return false;
        }
        self.rpc_grantable(target)
            && self.ids.as_ref().is_none_or(|allowed| {
                allowed.contains(&target.id)
                    && target.grantable_role_ids.as_ref().map_or(
                        !target.permissions.contains(&Permission::UserRoleAssign),
                        |delegates| delegates.iter().all(|id| allowed.contains(id)),
                    )
            })
    }

    fn rpc_grantable(&self, target: &RoleRecord) -> bool {
        self.rpcs.as_ref().is_none_or(|allowed| {
            target
                .allowed_rpcs
                .as_ref()
                .is_some_and(|target_rpcs| target_rpcs.iter().all(|name| allowed.contains(name)))
        })
    }

    pub(crate) fn check_permission_edit(
        &self,
        target: &RoleRecord,
        change: RolePermissionsChange<'_>,
        operator_permissions: &[Permission],
    ) -> Result<(), ApiError> {
        let changes_scope = !matches!(change.grant_scope, GrantScopeChange::Preserve)
            || !matches!(change.rpc_scope, GrantScopeChange::Preserve);
        if (changes_scope && (!self.is_admin || target.id == ADMIN_ROLE))
            || (!self.is_admin && target.id == ADMIN_ROLE)
        {
            return Err(ApiError::new(BusinessCode::PermissionDenied));
        }
        if !self.is_admin
            && change.permissions.iter().any(|permission| {
                !target.permissions.contains(permission)
                    && !operator_permissions.contains(permission)
            })
        {
            return Err(ApiError::new(BusinessCode::PermissionDenied));
        }
        if !self.is_admin
            && (self.ids.is_some() || self.rpcs.is_some())
            && (!self.can_grant(target)
                || !change
                    .permissions
                    .iter()
                    .all(|permission| operator_permissions.contains(permission))
                || (self.ids.is_some()
                    && target.grantable_role_ids.is_none()
                    && change.permissions.contains(&Permission::UserRoleAssign)))
        {
            return Err(ApiError::new(BusinessCode::PermissionDenied));
        }
        change.check_restricted_permissions(&target.permissions, operator_permissions)
    }
}

pub(crate) fn permission_diff(
    target: &RoleRecord,
    change: RolePermissionsChange<'_>,
) -> ConfirmationDiff {
    let view = |permissions: &[Permission], ids: Option<&[String]>, rpcs: Option<&[String]>| {
        let codes = Permission::all()
            .into_iter()
            .filter(|permission| permissions.contains(permission))
            .map(Permission::code)
            .collect::<Vec<_>>();
        let mut current =
            serde_json::Map::from_iter([("permissions".to_owned(), serde_json::json!(codes))]);
        if !matches!(change.grant_scope, GrantScopeChange::Preserve) {
            current.insert(
                "grantScope".to_owned(),
                ids.map_or_else(
                    || serde_json::json!({ "inherited": true, "roleIds": [] }),
                    |ids| serde_json::json!({ "roleIds": ids }),
                ),
            );
        }
        if !matches!(change.rpc_scope, GrantScopeChange::Preserve) {
            current.insert(
                "rpcScope".to_owned(),
                rpcs.map_or_else(
                    || serde_json::json!({ "inherited": true, "rpcNames": [] }),
                    |ids| serde_json::json!({ "rpcNames": ids }),
                ),
            );
        }
        serde_json::Value::Object(current)
    };
    ConfirmationDiff {
        target: target.id.clone(),
        before: view(
            &target.permissions,
            target.grantable_role_ids.as_deref(),
            target.allowed_rpcs.as_deref(),
        ),
        after: view(
            change.permissions,
            change
                .grant_scope
                .resolve(target.grantable_role_ids.as_deref()),
            change.rpc_scope.resolve(target.allowed_rpcs.as_deref()),
        ),
    }
}

//! Administrative permission codes shared by runtime checks and role editing.

/// A stable permission code granted through a role.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Permission {
    /// Read the user list (`user:read`).
    UserRead,
    /// Update an approved user's administrative profile and status.
    UserManage,
    /// Read roles (`role:read`).
    RoleRead,
    /// Read the permission dictionary (`permission:read`).
    PermissionRead,
    /// Review access applications (`access:review`).
    AccessReview,
    /// Maintain the department directory.
    DepartmentManage,
    /// Assign roles to users (`user:role:assign`).
    UserRoleAssign,
    /// Replace a role's permission set (`role:permission:write`).
    RolePermissionWrite,
    /// Read and configure sensitive operation verification policies.
    SecurityPolicyManage,
    /// Read sensitive operation audit events.
    AuditRead,
    /// Read and manage request rate limit rules.
    RateLimitManage,
    /// 查看监控总览。
    ObservabilityDashboardRead,
    /// 查看接口指标。
    ObservabilityMetricsRead,
    /// 查看调用链。
    ObservabilityTracesRead,
    /// 查看日志。
    ObservabilityLogsRead,
    /// 查看数据库监控。
    ObservabilityPostgresRead,
    /// 查看缓存监控。
    ObservabilityRedisRead,
    /// 查看告警规则。
    ObservabilityAlertsRead,
    /// 管理告警规则。
    ObservabilityAlertsManage,
    /// 配置测试对象存储。
    StorageConfigure,
    /// 执行对象存储测试。
    StorageTest,
    /// 查看对象存储测试结果。
    StorageRead,
    /// 配置通知沙箱。
    NotificationConfigure,
    /// 管理通知模板。
    NotificationTemplate,
    /// 执行通知沙箱测试。
    NotificationTest,
    /// 查看通知测试结果。
    NotificationRead,
}

impl Permission {
    pub(crate) const OBSERVABILITY: [Self; 8] = [
        Self::ObservabilityDashboardRead,
        Self::ObservabilityMetricsRead,
        Self::ObservabilityTracesRead,
        Self::ObservabilityLogsRead,
        Self::ObservabilityPostgresRead,
        Self::ObservabilityRedisRead,
        Self::ObservabilityAlertsRead,
        Self::ObservabilityAlertsManage,
    ];
    pub(crate) const INTEGRATION: [Self; 7] = [
        Self::StorageConfigure,
        Self::StorageTest,
        Self::StorageRead,
        Self::NotificationConfigure,
        Self::NotificationTemplate,
        Self::NotificationTest,
        Self::NotificationRead,
    ];

    /// The wire code for this permission, e.g. `user:read`.
    #[must_use]
    pub fn code(self) -> &'static str {
        match self {
            Self::UserRead => "user:read",
            Self::UserManage => "user:manage",
            Self::RoleRead => "role:read",
            Self::PermissionRead => "permission:read",
            Self::AccessReview => "access:review",
            Self::DepartmentManage => "department:manage",
            Self::UserRoleAssign => "user:role:assign",
            Self::RolePermissionWrite => "role:permission:write",
            Self::SecurityPolicyManage => "security:policy:manage",
            Self::ObservabilityDashboardRead => "observability:dashboard:read",
            Self::ObservabilityMetricsRead => "observability:metrics:read",
            Self::ObservabilityTracesRead => "observability:traces:read",
            Self::ObservabilityLogsRead => "observability:logs:read",
            Self::ObservabilityPostgresRead => "observability:postgres:read",
            Self::ObservabilityRedisRead => "observability:redis:read",
            Self::ObservabilityAlertsRead => "observability:alerts:read",
            Self::ObservabilityAlertsManage => "observability:alerts:manage",
            Self::AuditRead => "audit:read",
            Self::RateLimitManage => "rate-limit:manage",
            Self::StorageConfigure => "storage:configure",
            Self::StorageTest => "storage:test",
            Self::StorageRead => "storage:read",
            Self::NotificationConfigure => "notification:configure",
            Self::NotificationTemplate => "notification:template",
            Self::NotificationTest => "notification:test",
            Self::NotificationRead => "notification:read",
        }
    }

    /// The display name shown in the permission dictionary.
    #[must_use]
    pub fn name(self) -> &'static str {
        match self {
            Self::UserRead => "查看用户",
            Self::UserManage => "管理用户",
            Self::RoleRead => "查看角色",
            Self::PermissionRead => "查看权限",
            Self::AccessReview => "审批申请",
            Self::DepartmentManage => "管理部门",
            Self::UserRoleAssign => "分配角色",
            Self::RolePermissionWrite => "配置角色权限",
            Self::SecurityPolicyManage => "管理二次验证策略",
            Self::ObservabilityDashboardRead => "查看监控总览",
            Self::ObservabilityMetricsRead => "查看接口指标",
            Self::ObservabilityTracesRead => "查看调用链",
            Self::ObservabilityLogsRead => "查看日志",
            Self::ObservabilityPostgresRead => "查看数据库监控",
            Self::ObservabilityRedisRead => "查看缓存监控",
            Self::ObservabilityAlertsRead => "查看告警规则",
            Self::ObservabilityAlertsManage => "管理告警规则",
            Self::AuditRead => "读取审计记录",
            Self::RateLimitManage => "管理限流配置",
            Self::StorageConfigure => "配置测试对象存储",
            Self::StorageTest => "执行对象存储测试",
            Self::StorageRead => "查看对象存储测试结果",
            Self::NotificationConfigure => "配置通知沙箱",
            Self::NotificationTemplate => "管理通知模板",
            Self::NotificationTest => "执行通知沙箱测试",
            Self::NotificationRead => "查看通知测试结果",
        }
    }

    /// Parses a permission code.
    ///
    /// # Errors
    ///
    /// Returns [`None`] for an unknown code.
    #[must_use]
    pub fn from_code(code: &str) -> Option<Self> {
        match code {
            "user:read" => Some(Self::UserRead),
            "user:manage" => Some(Self::UserManage),
            "role:read" => Some(Self::RoleRead),
            "permission:read" => Some(Self::PermissionRead),
            "access:review" => Some(Self::AccessReview),
            "department:manage" => Some(Self::DepartmentManage),
            "user:role:assign" => Some(Self::UserRoleAssign),
            "role:permission:write" => Some(Self::RolePermissionWrite),
            "security:policy:manage" => Some(Self::SecurityPolicyManage),
            "observability:dashboard:read" => Some(Self::ObservabilityDashboardRead),
            "observability:metrics:read" => Some(Self::ObservabilityMetricsRead),
            "observability:traces:read" => Some(Self::ObservabilityTracesRead),
            "observability:logs:read" => Some(Self::ObservabilityLogsRead),
            "observability:postgres:read" => Some(Self::ObservabilityPostgresRead),
            "observability:redis:read" => Some(Self::ObservabilityRedisRead),
            "observability:alerts:read" => Some(Self::ObservabilityAlertsRead),
            "observability:alerts:manage" => Some(Self::ObservabilityAlertsManage),
            "audit:read" => Some(Self::AuditRead),
            "rate-limit:manage" => Some(Self::RateLimitManage),
            "storage:configure" => Some(Self::StorageConfigure),
            "storage:test" => Some(Self::StorageTest),
            "storage:read" => Some(Self::StorageRead),
            "notification:configure" => Some(Self::NotificationConfigure),
            "notification:template" => Some(Self::NotificationTemplate),
            "notification:test" => Some(Self::NotificationTest),
            "notification:read" => Some(Self::NotificationRead),
            _ => None,
        }
    }

    /// Every known permission, in display order.
    #[must_use]
    pub fn all() -> [Self; 26] {
        [
            Self::UserRead,
            Self::UserManage,
            Self::RoleRead,
            Self::PermissionRead,
            Self::AccessReview,
            Self::DepartmentManage,
            Self::UserRoleAssign,
            Self::RolePermissionWrite,
            Self::SecurityPolicyManage,
            Self::ObservabilityDashboardRead,
            Self::ObservabilityMetricsRead,
            Self::ObservabilityTracesRead,
            Self::ObservabilityLogsRead,
            Self::ObservabilityPostgresRead,
            Self::ObservabilityRedisRead,
            Self::ObservabilityAlertsRead,
            Self::ObservabilityAlertsManage,
            Self::AuditRead,
            Self::RateLimitManage,
            Self::StorageConfigure,
            Self::StorageTest,
            Self::StorageRead,
            Self::NotificationConfigure,
            Self::NotificationTemplate,
            Self::NotificationTest,
            Self::NotificationRead,
        ]
    }
}

#[cfg(test)]
mod observability_tests {
    use super::Permission;
    #[test]
    fn test_should_register_observability_grants_separately_from_audit() -> Result<(), &'static str>
    {
        for name in [
            "dashboard:read",
            "metrics:read",
            "traces:read",
            "logs:read",
            "postgres:read",
            "redis:read",
            "alerts:read",
            "alerts:manage",
        ] {
            let code = format!("observability:{name}");
            let permission =
                Permission::from_code(&code).ok_or("unregistered monitoring permission")?;
            assert_ne!(permission, Permission::AuditRead);
            assert_eq!(permission.code(), code);
            assert!(Permission::all().contains(&permission));
        }
        Ok(())
    }
}

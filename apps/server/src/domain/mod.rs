//! `WearBase` v0.1 domain primitives: business error codes, permission codes,
//! and the typed application error used across the service boundary.
//!
//! These values are the machine-readable contract shared by the HTTP transport
//! and (in a later slice) the PB transport. The numeric codes and stable `msg`
//! identifiers must never change; see `proto/wearbase/admin/v1/*.proto` and the
//! cross-module contract.

pub(crate) mod audit;
pub(crate) mod confirmation;
mod enterprise;
pub(crate) mod integration;
pub(crate) mod profile_email;
pub(crate) mod quota;
mod ratelimit;
pub(crate) mod role_grants;
pub(crate) mod step_up;
pub(crate) mod totp;

use std::fmt;

pub(crate) use confirmation::confirmation_key;
pub use confirmation::{Confirmation, ConfirmationService};
pub use enterprise::{
    DingtalkIdentityVerifier, EnterpriseProvider, FeishuIdentityVerifier, IdentityVerification,
    IdentityVerifier, MockEnterpriseProvider, NoopIdentityVerifier, WecomIdentityVerifier,
};
pub use ratelimit::RateLimiter;
use serde::Serialize;
pub use totp::{TotpSecret, TotpVerifier, VerifyOutcome};

use crate::proto::admin::v1;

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
    pub fn all() -> [Self; 18] {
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

/// A fixed business error code.
///
/// The numeric value and `msg` string are part of the machine-readable
/// contract and appear identically in the HTTP envelope and the PB
/// `BusinessError` detail.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BusinessCode {
    /// `40001` — a request field failed validation.
    InvalidField,
    /// `40101` — no valid session credential was presented.
    Unauthenticated,
    /// `40102` — the presented session has expired.
    SessionExpired,
    /// `40103` — the login challenge has expired.
    ChallengeExpired,
    /// `40104` — the TOTP code is wrong, expired, or malformed.
    InvalidTotpCode,
    /// `40301` — the application is not approved.
    ApplicationNotApproved,
    /// `40302` — the caller lacks the required permission.
    PermissionDenied,
    /// `40303` — the write needs fresh verification for this operation.
    StepUpRequired,
    /// `40401` — the resource does not exist.
    NotFound,
    /// `40901` — the write requires an explicit confirmation.
    ConfirmationRequired,
    /// `40902` — the revision changed; re-read and retry.
    RevisionConflict,
    /// `42901` — the interface rate limit was exceeded.
    RateLimited,
    /// `50001` — an unexpected internal failure.
    InternalError,
    /// `50301` — a required dependency is unavailable.
    ServiceUnavailable,
}

impl BusinessCode {
    /// The fixed numeric code, e.g. `40101`.
    #[must_use]
    pub fn code(self) -> i32 {
        match self {
            Self::InvalidField => 40001,
            Self::Unauthenticated => 40101,
            Self::SessionExpired => 40102,
            Self::ChallengeExpired => 40103,
            Self::InvalidTotpCode => 40104,
            Self::ApplicationNotApproved => 40301,
            Self::PermissionDenied => 40302,
            Self::StepUpRequired => 40303,
            Self::NotFound => 40401,
            Self::ConfirmationRequired => 40901,
            Self::RevisionConflict => 40902,
            Self::RateLimited => 42901,
            Self::InternalError => 50001,
            Self::ServiceUnavailable => 50301,
        }
    }

    /// The stable `snake_case` reason identifier.
    #[must_use]
    pub fn msg(self) -> &'static str {
        match self {
            Self::InvalidField => "invalid_field",
            Self::Unauthenticated => "unauthenticated",
            Self::SessionExpired => "session_expired",
            Self::ChallengeExpired => "challenge_expired",
            Self::InvalidTotpCode => "invalid_totp_code",
            Self::ApplicationNotApproved => "application_not_approved",
            Self::PermissionDenied => "permission_denied",
            Self::StepUpRequired => "step_up_required",
            Self::NotFound => "not_found",
            Self::ConfirmationRequired => "confirmation_required",
            Self::RevisionConflict => "revision_conflict",
            Self::RateLimited => "rate_limited",
            Self::InternalError => "internal_error",
            Self::ServiceUnavailable => "service_unavailable",
        }
    }

    /// The HTTP status code paired with this business code.
    #[must_use]
    pub fn http_status(self) -> http::StatusCode {
        use http::StatusCode;
        match self {
            Self::InvalidField => StatusCode::BAD_REQUEST,
            Self::Unauthenticated
            | Self::SessionExpired
            | Self::ChallengeExpired
            | Self::InvalidTotpCode => StatusCode::UNAUTHORIZED,
            Self::ApplicationNotApproved | Self::PermissionDenied | Self::StepUpRequired => {
                StatusCode::FORBIDDEN
            }
            Self::NotFound => StatusCode::NOT_FOUND,
            Self::ConfirmationRequired | Self::RevisionConflict => StatusCode::CONFLICT,
            Self::RateLimited => StatusCode::TOO_MANY_REQUESTS,
            Self::InternalError => StatusCode::INTERNAL_SERVER_ERROR,
            Self::ServiceUnavailable => StatusCode::SERVICE_UNAVAILABLE,
        }
    }

    /// The equivalent `google.rpc.Code` for the PB transport.
    #[must_use]
    pub fn rpc_code(self) -> i32 {
        // Matches the contract's PB status column.
        match self {
            Self::InvalidField => 3, // INVALID_ARGUMENT
            Self::Unauthenticated
            | Self::SessionExpired
            | Self::ChallengeExpired
            | Self::InvalidTotpCode => 16, // UNAUTHENTICATED
            Self::ApplicationNotApproved | Self::PermissionDenied => 7, // PERMISSION_DENIED
            Self::NotFound => 5,     // NOT_FOUND
            Self::ConfirmationRequired | Self::StepUpRequired => 9, // FAILED_PRECONDITION
            Self::RevisionConflict => 10, // ABORTED
            Self::RateLimited => 8,  // RESOURCE_EXHAUSTED
            Self::InternalError => 13, // INTERNAL
            Self::ServiceUnavailable => 14, // UNAVAILABLE
        }
    }
}

/// A structured, transport-independent application error.
///
/// The optional `data` payload carries only machine-consumable detail, such as
/// field errors, confirmation tokens, or a retry window. It is serialized into
/// the HTTP envelope's `data` member and, for PB, into a typed `google.rpc`
/// detail.
#[derive(Debug, Clone)]
pub struct ApiError {
    code: BusinessCode,
    data: Option<serde_json::Value>,
}

impl ApiError {
    /// Creates an error from a business code with no typed detail.
    #[must_use]
    pub fn new(code: BusinessCode) -> Self {
        Self { code, data: None }
    }

    /// Attaches a typed JSON detail payload.
    #[must_use]
    pub fn with_data(mut self, data: serde_json::Value) -> Self {
        self.data = Some(data);
        self
    }

    /// The business code.
    #[must_use]
    pub fn code(&self) -> BusinessCode {
        self.code
    }

    /// The numeric business code.
    #[must_use]
    pub fn business_code(&self) -> i32 {
        self.code.code()
    }

    /// The stable reason identifier.
    #[must_use]
    pub fn msg(&self) -> &'static str {
        self.code.msg()
    }

    /// The optional typed detail payload.
    #[must_use]
    pub fn data(&self) -> Option<&serde_json::Value> {
        self.data.as_ref()
    }

    /// The retry window carried by a rate-limit rejection, if any.
    ///
    /// This is the single source both transports use for the `Retry-After`
    /// header and the typed `retryAfterSeconds` detail, so the two values can
    /// never drift: when a decision carries no wait value, both omit it.
    #[must_use]
    pub fn retry_after_seconds(&self) -> Option<u64> {
        if self.code != BusinessCode::RateLimited {
            return None;
        }
        self.data
            .as_ref()
            .and_then(|data| data.get("retryAfterSeconds"))
            .and_then(serde_json::Value::as_u64)
    }

    /// An unexpected internal failure carrying no detail.
    #[must_use]
    pub fn internal() -> Self {
        Self::new(BusinessCode::InternalError)
    }

    /// A field validation failure with per-field reasons.
    #[allow(
        clippy::needless_pass_by_value,
        reason = "the fields are moved into the JSON detail payload"
    )]
    #[must_use]
    pub fn invalid_field(fields: Vec<FieldError>) -> Self {
        Self::new(BusinessCode::InvalidField).with_data(serde_json::json!({
            "fields": fields,
        }))
    }

    /// A required confirmation with a short-lived token and visible diff.
    #[allow(
        clippy::needless_pass_by_value,
        reason = "the diff is moved into the JSON detail payload"
    )]
    #[must_use]
    pub fn confirmation(token: &str, expires_at: &str, diff: ConfirmationDiff) -> Self {
        Self::new(BusinessCode::ConfirmationRequired).with_data(serde_json::json!({
            "confirmationToken": token,
            "expiresAt": expires_at,
            "diff": diff,
        }))
    }

    /// A rate-limit rejection with an optional integer retry window.
    #[must_use]
    pub fn rate_limited(retry_after_seconds: Option<u64>) -> Self {
        let data =
            retry_after_seconds.map(|seconds| serde_json::json!({ "retryAfterSeconds": seconds }));
        Self {
            code: BusinessCode::RateLimited,
            data,
        }
    }
    pub(crate) fn scoped_rate_limited(wait: u64, scope: ratelimit::RateLimitScope) -> Self {
        Self::new(BusinessCode::RateLimited).with_data(serde_json::json!({
            "retryAfterSeconds": wait,
            "scope": scope.wire(),
        }))
    }
}

impl fmt::Display for ApiError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{} ({})", self.msg(), self.business_code())
    }
}

impl std::error::Error for ApiError {}

/// A single field validation failure.
#[derive(Debug, Clone, Serialize)]
pub struct FieldError {
    /// The offending field name in `ProtoJSON` (camelCase).
    pub field: &'static str,
    /// A stable reason identifier, e.g. `required` or `invalid`.
    pub reason: &'static str,
}

/// The before/after view of a change shown in a confirmation prompt.
#[derive(Debug, Clone, Serialize)]
pub struct ConfirmationDiff {
    /// The target object's opaque identifier (role or user id).
    pub target: String,
    /// The authorized-visible state before the change.
    pub before: serde_json::Value,
    /// The authorized-visible state after the change.
    pub after: serde_json::Value,
}

/// Maps a domain provider to the proto `EnterpriseProvider` enum.
#[must_use]
pub fn provider_to_proto(provider: EnterpriseProvider) -> v1::EnterpriseProvider {
    match provider {
        EnterpriseProvider::Feishu => v1::EnterpriseProvider::Feishu,
        EnterpriseProvider::Dingtalk => v1::EnterpriseProvider::Dingtalk,
        EnterpriseProvider::Wecom => v1::EnterpriseProvider::Wecom,
    }
}

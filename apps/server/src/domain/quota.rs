//! Canonical admin RPC identities and revisioned request quotas.

use crate::domain::{ApiError, BusinessCode};

/// An endpoint admitted by the admin API, independently of its wire transport.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub(crate) struct Endpoint(&'static str);

pub(crate) const ENDPOINTS: &[Endpoint] = &[
    Endpoint("AccessService/Apply"),
    Endpoint("AccessService/GetApplication"),
    Endpoint("AccessService/Review"),
    Endpoint("AuditService/ListEvents"),
    Endpoint("AuthService/BeginTotpBinding"),
    Endpoint("AuthService/CompleteEnterpriseLogin"),
    Endpoint("AuthService/GetSession"),
    Endpoint("AuthService/Logout"),
    Endpoint("AuthService/StartLogin"),
    Endpoint("AuthService/VerifyTotp"),
    Endpoint("IamService/AssignRole"),
    Endpoint("IamService/ListPermissions"),
    Endpoint("IamService/ListRoles"),
    Endpoint("IamService/ListUsers"),
    Endpoint("IamService/SetRolePermissions"),
    Endpoint("NotificationService/GetChannelConfig"),
    Endpoint("NotificationService/GetResult"),
    Endpoint("NotificationService/ListTemplates"),
    Endpoint("NotificationService/PreviewTemplate"),
    Endpoint("NotificationService/SaveTemplate"),
    Endpoint("NotificationService/SendTest"),
    Endpoint("NotificationService/SetChannelConfig"),
    Endpoint("RateLimitService/GetRule"),
    Endpoint("RateLimitService/ListRules"),
    Endpoint("RateLimitService/SetRule"),
    Endpoint("SecurityService/ListStepUpPolicies"),
    Endpoint("SecurityService/SetStepUpPolicy"),
    Endpoint("SecurityService/VerifyStepUp"),
    Endpoint("StorageService/GetProviderConfig"),
    Endpoint("StorageService/GetResult"),
    Endpoint("StorageService/GetTestObject"),
    Endpoint("StorageService/PutTestObject"),
    Endpoint("StorageService/SetProviderConfig"),
];

impl Endpoint {
    pub(crate) fn parse(rpc: &str) -> Option<Self> {
        ENDPOINTS.iter().copied().find(|endpoint| endpoint.0 == rpc)
    }

    pub(crate) fn from_json_path(path: &str) -> Option<Self> {
        let target = path.trim_end_matches('/').strip_prefix("/api/admin/v1/")?;
        Self::parse(if target == "session" {
            "AuthService/GetSession"
        } else {
            target
        })
    }

    pub(crate) fn name(self) -> &'static str {
        self.0
    }
}

#[derive(Debug, Clone, Copy)]
pub(crate) enum RuleTarget<'a> {
    Endpoint(Endpoint),
    User(&'a str),
}

#[derive(Debug, Clone, Copy)]
pub(crate) struct Quota {
    pub(crate) max_requests: u32,
    pub(crate) window_seconds: u32,
}

#[derive(Debug, Clone, Copy, Default)]
pub(crate) struct QuotaRule {
    pub(crate) revision: i64,
    pub(crate) quota: Option<Quota>,
}

#[derive(Debug)]
pub(crate) struct RequestRules {
    pub(crate) endpoint: QuotaRule,
    pub(crate) personal: Option<(String, QuotaRule)>,
}

impl QuotaRule {
    pub(crate) fn next_revision(self, expected: i64) -> Result<i64, ApiError> {
        if self.revision != expected {
            return Err(ApiError::new(BusinessCode::RevisionConflict));
        }
        expected
            .checked_add(1)
            .ok_or_else(|| ApiError::new(BusinessCode::InternalError))
    }
}

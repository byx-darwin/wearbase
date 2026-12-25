//! Canonical admin RPC identities and revisioned request quotas.

use crate::domain::{ApiError, BusinessCode};

/// An endpoint admitted by the admin API, independently of its wire transport.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub(crate) struct Endpoint(&'static str);

pub(crate) const ENDPOINTS: &[Endpoint] = &[
    Endpoint("AccessService/Apply"),
    Endpoint("AccessService/GetApplication"),
    Endpoint("AccessService/ListApplications"),
    Endpoint("AccessService/ListDepartments"),
    Endpoint("AccessService/SaveDepartment"),
    Endpoint("AccessService/Review"),
    Endpoint("AuditService/GetIncident"),
    Endpoint("AuditService/ListEvents"),
    Endpoint("AuditService/ListIncidents"),
    Endpoint("AuditService/ReviewIncident"),
    Endpoint("AuthService/BeginTotpBinding"),
    Endpoint("AuthService/BeginTotpReplacement"),
    Endpoint("AuthService/CompleteEnterpriseLogin"),
    Endpoint("AuthService/ConfirmTotpReplacement"),
    Endpoint("AuthService/GetSession"),
    Endpoint("AuthService/Logout"),
    Endpoint("AuthService/StartLogin"),
    Endpoint("AuthService/StartTotpReplacement"),
    Endpoint("AuthService/VerifyTotp"),
    Endpoint("AuthService/VerifyTotpReplacementIdentity"),
    Endpoint("IamService/AssignRole"),
    Endpoint("IamService/ListApiResources"),
    Endpoint("IamService/ListMenuRules"),
    Endpoint("IamService/ListPermissions"),
    Endpoint("IamService/ListRoles"),
    Endpoint("IamService/ListUsers"),
    Endpoint("IamService/SaveMenuRule"),
    Endpoint("IamService/SetRolePermissions"),
    Endpoint("IamService/UpdateUser"),
    Endpoint("NotificationService/GetChannelConfig"),
    Endpoint("NotificationService/ListProviders"),
    Endpoint("NotificationService/ListSmsScenes"),
    Endpoint("NotificationService/GetResult"),
    Endpoint("NotificationService/ListTemplates"),
    Endpoint("NotificationService/PreviewTemplate"),
    Endpoint("NotificationService/SaveSmsScene"),
    Endpoint("NotificationService/SaveTemplate"),
    Endpoint("NotificationService/SendTest"),
    Endpoint("NotificationService/SetChannelConfig"),
    Endpoint("NotificationService/StartSmsSceneTest"),
    Endpoint("NotificationService/VerifySmsSceneTest"),
    Endpoint("ObservabilityService/GetDependency"),
    Endpoint("ObservabilityService/GetEndpoint"),
    Endpoint("ObservabilityService/GetOverview"),
    Endpoint("ObservabilityService/GetTrace"),
    Endpoint("ObservabilityService/ListAlertEvents"),
    Endpoint("ObservabilityService/ListAlertRules"),
    Endpoint("ObservabilityService/ListEndpoints"),
    Endpoint("ObservabilityService/ListLogs"),
    Endpoint("ObservabilityService/ListSlowOperations"),
    Endpoint("ObservabilityService/ListTraces"),
    Endpoint("ObservabilityService/PreviewAlertRule"),
    Endpoint("ObservabilityService/SaveAlertRule"),
    Endpoint("ObservabilityService/SetAlertRuleEnabled"),
    Endpoint("ProfileService/ConfirmEmail"),
    Endpoint("ProfileService/GetEmail"),
    Endpoint("ProfileService/SendEmailCode"),
    Endpoint("RateLimitService/GetRule"),
    Endpoint("RateLimitService/ListRules"),
    Endpoint("RateLimitService/SetDefaultRule"),
    Endpoint("RateLimitService/SetRule"),
    Endpoint("SecurityService/ListStepUpPolicies"),
    Endpoint("SecurityService/SetStepUpPolicy"),
    Endpoint("SecurityService/VerifyStepUp"),
    Endpoint("StorageService/GetProviderConfig"),
    Endpoint("StorageService/ListProviders"),
    Endpoint("StorageService/GetResult"),
    Endpoint("StorageService/GetTestObject"),
    Endpoint("StorageService/GetTopology"),
    Endpoint("StorageService/PutTestObject"),
    Endpoint("StorageService/SaveTopology"),
    Endpoint("StorageService/SetProviderConfig"),
];

pub(crate) fn is_totp_replacement(method: &str) -> bool {
    matches!(
        method,
        "AuthService/StartTotpReplacement"
            | "AuthService/VerifyTotpReplacementIdentity"
            | "AuthService/BeginTotpReplacement"
            | "AuthService/ConfirmTotpReplacement"
    )
}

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

    pub(crate) fn role_scoped(self) -> bool {
        !self.0.starts_with("AuthService/")
            && !self.0.starts_with("ProfileService/")
            && !matches!(
                self.0,
                "AccessService/Apply"
                    | "AccessService/GetApplication"
                    | "AccessService/ListDepartments"
                    | "IamService/ListMenuRules"
                    | "SecurityService/VerifyStepUp"
            )
    }

    pub(crate) fn name(self) -> &'static str {
        self.0
    }

    pub(crate) fn json_route(self) -> (&'static str, String) {
        if self.name() == "AuthService/GetSession" {
            ("GET", "/api/admin/v1/session".to_owned())
        } else {
            ("POST", format!("/api/admin/v1/{}", self.name()))
        }
    }

    pub(crate) fn protobuf_path(self) -> String {
        format!("/pb/admin/v1/{}", self.name())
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
    pub(crate) rpc_allowed: bool,
    pub(crate) endpoint: QuotaRule,
    pub(crate) default: QuotaRule,
    pub(crate) personal: Option<(String, QuotaRule)>,
}

#[derive(Debug)]
pub(crate) struct RuleWithDefault {
    pub(crate) rule: QuotaRule,
    pub(crate) default: QuotaRule,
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

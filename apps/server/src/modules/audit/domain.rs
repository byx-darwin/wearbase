//! Audit records contain only server-selected identifiers and outcomes.

use time::OffsetDateTime;

use crate::proto::admin::v1::{AuditMethod, AuditOutcome};

#[derive(Debug, Clone, Copy)]
pub(crate) enum SensitiveOperation {
    AssignRole,
    SetRolePermissions,
    SetStepUpPolicy,
    SetStorageConfig,
    SaveStorageTopology,
    SetNotificationConfig,
    SaveSmsScene,
    ConfirmTotpReplacement,
    ConfirmProfileEmail,
    SaveDepartment,
    SaveMenuRule,
    UpdateUser,
    ReviewApplication,
    SaveAlertRule,
    SetAlertRuleEnabled,
    ListLogs,
    GetTrace,
    ListTraces,
    ListSlowOperations,
    ReviewIncident,
}

impl SensitiveOperation {
    pub(crate) fn from_rpc(method: &str) -> Option<Self> {
        match method {
            "IamService/AssignRole" => Some(Self::AssignRole),
            "IamService/SetRolePermissions" => Some(Self::SetRolePermissions),
            "SecurityService/SetStepUpPolicy" => Some(Self::SetStepUpPolicy),
            "StorageService/SetProviderConfig" => Some(Self::SetStorageConfig),
            "StorageService/SaveTopology" => Some(Self::SaveStorageTopology),
            "NotificationService/SetChannelConfig" => Some(Self::SetNotificationConfig),
            "NotificationService/SaveSmsScene" => Some(Self::SaveSmsScene),
            "AccessService/Review" => Some(Self::ReviewApplication),
            "ObservabilityService/SaveAlertRule" => Some(Self::SaveAlertRule),
            "ObservabilityService/SetAlertRuleEnabled" => Some(Self::SetAlertRuleEnabled),
            "ObservabilityService/ListLogs" => Some(Self::ListLogs),
            "ObservabilityService/GetTrace" => Some(Self::GetTrace),
            "ObservabilityService/ListTraces" => Some(Self::ListTraces),
            "ObservabilityService/ListSlowOperations" => Some(Self::ListSlowOperations),
            "AuditService/ReviewIncident" => Some(Self::ReviewIncident),
            "IamService/UpdateUser" => Some(Self::UpdateUser),
            "IamService/SaveMenuRule" => Some(Self::SaveMenuRule),
            "AccessService/SaveDepartment" => Some(Self::SaveDepartment),
            "AuthService/ConfirmTotpReplacement" => Some(Self::ConfirmTotpReplacement),
            "ProfileService/ConfirmEmail" => Some(Self::ConfirmProfileEmail),
            _ => None,
        }
    }

    pub(crate) fn wire(self) -> AuditMethod {
        match self {
            Self::AssignRole => AuditMethod::AssignRole,
            Self::SetRolePermissions => AuditMethod::SetRolePermissions,
            Self::SetStepUpPolicy => AuditMethod::SetStepUpPolicy,
            Self::SetStorageConfig | Self::SaveStorageTopology => AuditMethod::SetStorageConfig,
            Self::SetNotificationConfig => AuditMethod::SetNotificationConfig,
            Self::SaveSmsScene => AuditMethod::SaveSmsScene,
            Self::ReviewApplication => AuditMethod::ReviewApplication,
            Self::SaveAlertRule => AuditMethod::SaveAlertRule,
            Self::SetAlertRuleEnabled => AuditMethod::SetAlertRuleEnabled,
            Self::ListLogs => AuditMethod::ListLogs,
            Self::GetTrace => AuditMethod::GetTrace,
            Self::ListTraces => AuditMethod::ListTraces,
            Self::ListSlowOperations => AuditMethod::ListSlowOperations,
            Self::ReviewIncident => AuditMethod::ReviewIncident,
            Self::UpdateUser => AuditMethod::UpdateUser,
            Self::SaveDepartment => AuditMethod::SaveDepartment,
            Self::SaveMenuRule => AuditMethod::SaveMenuRule,
            Self::ConfirmTotpReplacement => AuditMethod::ConfirmTotpReplacement,
            Self::ConfirmProfileEmail => AuditMethod::ConfirmProfileEmail,
        }
    }
}

/// Only normalized window endpoints, result size and elapsed time. Never store
/// the caller's search terms, trace identifiers, log bodies or access tokens.
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct MonitorAudit {
    pub(crate) from: Option<i64>,
    pub(crate) to: Option<i64>,
    pub(crate) rows: usize,
    pub(crate) duration_ms: u128,
}

#[derive(Debug, Clone)]
pub(crate) struct AuditEvent {
    pub(crate) monitor_query: Option<MonitorAudit>,
    pub(crate) request_id: String,
    pub(crate) actor_user_id: String,
    pub(crate) method: AuditMethod,
    pub(crate) occurred_at: OffsetDateTime,
    pub(crate) outcome: AuditOutcome,
    pub(crate) business_code: i32,
}

#[derive(Debug, Clone)]
pub(crate) struct AuditWrite {
    pub(crate) event: AuditEvent,
    pub(crate) retain_from: i64,
}

#[derive(Debug, Clone)]
pub(crate) struct AuditRow {
    pub(crate) id: i64,
    pub(crate) event: AuditEvent,
}

#[derive(Debug)]
pub(crate) struct AuditQuery<'a> {
    pub(crate) request_id: Option<&'a str>,
    pub(crate) actor_user_id: Option<&'a str>,
    pub(crate) method: Option<AuditMethod>,
    pub(crate) outcome: Option<AuditOutcome>,
    pub(crate) from_inclusive: i64,
    pub(crate) to_exclusive: i64,
    pub(crate) before_id: Option<i64>,
    pub(crate) limit: i32,
}

impl AuditQuery<'_> {
    pub(crate) fn matches(&self, row: &AuditRow) -> bool {
        let event = &row.event;
        let occurred_at = event.occurred_at.unix_timestamp();
        self.before_id.is_none_or(|before| row.id < before)
            && (self.from_inclusive..self.to_exclusive).contains(&occurred_at)
            && self.request_id.is_none_or(|id| id == event.request_id)
            && self
                .actor_user_id
                .is_none_or(|actor| actor == event.actor_user_id)
            && self.method.is_none_or(|method| method == event.method)
            && self.outcome.is_none_or(|outcome| outcome == event.outcome)
    }
}

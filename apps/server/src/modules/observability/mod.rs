//! Administrative observations share the upstream adapter, never the Agent credentials or scope.
pub(crate) mod alerts;
pub(crate) mod handler;
mod repository;
pub(crate) use repository::{finish_delivery, next_delivery};
mod runtime;

use runtime::read;
pub(crate) use runtime::{Runtime, start};
use time::OffsetDateTime;

use crate::{
    domain::{ApiError, BusinessCode, Permission, invalid},
    modules::{audit::domain::AuditWrite, quota::domain::Endpoint},
    proto::admin::v1::{AlertQuery, AlertResult, MonitorQuery, MonitorResult},
    service::{AppState, Principal, resolve_principal},
    shared::guards,
};

fn denied() -> ApiError {
    ApiError::new(BusinessCode::PermissionDenied)
}

fn authorize(principal: &Principal, method: &str, q: &MonitorQuery) -> Result<(), ApiError> {
    let permission = match method {
        "GetOverview" => {
            if !matches!(q.audience.as_str(), "" | "all") || !q.rpc.is_empty() {
                return Err(denied());
            }
            Permission::ObservabilityDashboardRead
        }
        "GetEndpoint" if q.rpc.is_empty() && matches!(q.audience.as_str(), "" | "all") => {
            return Err(denied());
        }
        "GetEndpoint" | "ListEndpoints" => Permission::ObservabilityMetricsRead,
        "GetTrace" | "ListTraces" => Permission::ObservabilityTracesRead,
        "ListLogs" => Permission::ObservabilityLogsRead,
        "GetDependency" | "ListSlowOperations" => {
            if method == "ListSlowOperations" && !principal.can(Permission::ObservabilityTracesRead)
            {
                return Err(denied());
            }
            match q.kind.as_str() {
                "postgres" => Permission::ObservabilityPostgresRead,
                "redis" => Permission::ObservabilityRedisRead,
                _ => return Err(invalid("kind", "invalid")),
            }
        }
        _ => return Err(ApiError::new(BusinessCode::NotFound)),
    };
    if principal.can(permission) {
        Ok(())
    } else {
        Err(denied())
    }
}

async fn recheck(
    state: &AppState,
    principal: &Principal,
    token: &str,
    method: &str,
) -> Result<(), ApiError> {
    let now = state.now();
    let session = guards::resolve_session(state, Some(token), now).await?;
    let current = resolve_principal(state, &session).await?;
    if current.user_id != principal.user_id
        || !principal.permissions.iter().all(|p| current.can(*p))
    {
        return Err(denied());
    }
    let endpoint = Endpoint::parse(&format!("ObservabilityService/{method}")).ok_or_else(denied)?;
    if !state
        .store
        .request_rules(endpoint, Some(token), now)
        .await?
        .rpc_allowed
    {
        return Err(denied());
    }
    Ok(())
}

pub(crate) async fn monitor(
    state: &AppState,
    principal: &Principal,
    token: &str,
    method: &str,
    q: &MonitorQuery,
    audit: Option<&AuditWrite>,
) -> Result<MonitorResult, ApiError> {
    let started = std::time::Instant::now();
    authorize(principal, method, q)?;
    let _slot = state.monitoring.acquire(&principal.user_id)?;
    let pg = principal.can(Permission::ObservabilityPostgresRead);
    let redis = principal.can(Permission::ObservabilityRedisRead);
    let result = state.monitoring.fetch(method, q, pg, redis).await?;
    recheck(state, principal, token, method).await?;
    if let Some(event) = audit {
        let mut record = event.clone();
        if let Some(stats) = &mut record.event.monitor_query {
            stats.duration_ms = started.elapsed().as_millis();
            stats.rows = result.logs.len() + result.spans.len();
        }
        state.store.append_audit_record(&record).await?;
    }
    Ok(result)
}

macro_rules! audited_query {
    ($name:ident,$method:literal) => {
        pub(crate) async fn $name(
            state: &AppState,
            principal: &Principal,
            token: &str,
            q: &MonitorQuery,
            _now: OffsetDateTime,
            audit: Option<&AuditWrite>,
        ) -> Result<MonitorResult, ApiError> {
            monitor(state, principal, token, $method, q, audit).await
        }
    };
}
audited_query!(list_traces, "ListTraces");
audited_query!(get_trace, "GetTrace");
audited_query!(list_logs, "ListLogs");
audited_query!(list_slow_operations, "ListSlowOperations");

pub(crate) async fn alert_read(
    state: &AppState,
    principal: &Principal,
    token: &str,
    method: &str,
    q: &AlertQuery,
) -> Result<AlertResult, ApiError> {
    let _slot = state.monitoring.acquire(&principal.user_id)?;
    let now = state.now();
    let mut result = match method {
        "ListAlertRules" => alerts::list_alert_rules(state, principal, token, q, now, None).await?,
        "ListAlertEvents" => {
            alerts::list_alert_events(state, principal, token, q, now, None).await?
        }
        "PreviewAlertRule" => {
            alerts::preview_alert_rule(state, principal, token, q, now, None).await?
        }
        _ => return Err(ApiError::new(BusinessCode::NotFound)),
    };
    recheck(state, principal, token, method).await?;
    result.evaluation_enabled = state.monitoring.evaluation_enabled;
    result.delivery_enabled = state.monitoring.delivery_enabled;
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn test_should_reject_client_selected_upstreams_and_raw_filters() {
        use crate::proto::admin::v1::{AlertQuery, MonitorQuery};
        for key in ["url", "projectId", "rawQuery", "filter", "environment"] {
            let body = serde_json::json!({key:"not-a-filter"});
            assert!(serde_json::from_value::<MonitorQuery>(body.clone()).is_err());
            assert!(serde_json::from_value::<AlertQuery>(body).is_err());
        }
    }
    #[test]
    fn test_should_require_both_grants_for_slow_operations() {
        let mut user = Principal {
            user_id: "reader".into(),
            permissions: vec![Permission::AuditRead],
        };
        let q = MonitorQuery {
            kind: "postgres".into(),
            ..MonitorQuery::default()
        };
        assert!(authorize(&user, "GetDependency", &q).is_err());
        user.permissions.push(Permission::ObservabilityPostgresRead);
        assert!(authorize(&user, "GetDependency", &q).is_ok());
        assert!(authorize(&user, "ListSlowOperations", &q).is_err());
        user.permissions.push(Permission::ObservabilityTracesRead);
        assert!(authorize(&user, "ListSlowOperations", &q).is_ok());
        assert!(authorize(&user, "ListLogs", &q).is_err());
    }
    #[test]
    fn test_should_restrict_overview_to_the_complete_service() {
        let user = Principal {
            user_id: "reader".into(),
            permissions: vec![Permission::ObservabilityDashboardRead],
        };
        let metrics = Principal {
            user_id: "metrics".into(),
            permissions: vec![Permission::ObservabilityMetricsRead],
        };
        let mut q = MonitorQuery::default();
        assert!(authorize(&metrics, "GetEndpoint", &q).is_err());
        q.audience = "all".into();
        assert!(authorize(&metrics, "GetEndpoint", &q).is_err());
        q.audience.clear();
        assert!(authorize(&user, "GetOverview", &q).is_ok());
        assert!(authorize(&user, "ListEndpoints", &q).is_err());
        q.audience = "device".into();
        assert!(authorize(&metrics, "GetEndpoint", &q).is_ok());
        assert!(authorize(&user, "GetOverview", &q).is_err());
        q.audience.clear();
        q.rpc = "IamService/ListUsers".into();
        assert!(authorize(&user, "GetOverview", &q).is_err());
    }
}

//! Same authenticated, quota-limited operations as the binary transport.
use laravel::http::{Request, Response};
use serde_json::json;

use crate::{
    domain::ApiError,
    http::handlers::api::{
        audited_write, check_rate_limit, check_write_binding, error, parse_body, resolve_session,
        success,
    },
    modules::audit::domain::SensitiveOperation,
    service::{AppState, resolve_principal},
};

pub(crate) async fn dispatch(state: &AppState, req: &Request, rpc: &str) -> Response {
    let method = rpc.trim_start_matches("ObservabilityService/");
    macro_rules! audited {
        ($op:ident,$apply:path) => {
            audited_write(state, req, SensitiveOperation::$op, $apply, |out| {
                json!(out)
            })
            .await
        };
    }
    let response = match method {
        "SaveAlertRule" => audited!(SaveAlertRule, super::alerts::save_alert_rule),
        "SetAlertRuleEnabled" => {
            audited!(SetAlertRuleEnabled, super::alerts::set_alert_rule_enabled)
        }
        "GetTrace" => audited!(GetTrace, super::get_trace),
        "ListTraces" => audited!(ListTraces, super::list_traces),
        "ListLogs" => audited!(ListLogs, super::list_logs),
        "ListSlowOperations" => audited!(ListSlowOperations, super::list_slow_operations),
        _ => ordinary(state, req, method).await,
    };
    response.with_header("cache-control", "no-store")
}

async fn ordinary(state: &AppState, req: &Request, method: &str) -> Response {
    if let Some(resp) = check_rate_limit(state, req).await {
        return resp;
    }
    let result: Result<_, ApiError> = async {
        let session = resolve_session(state, req).await?;
        let principal = resolve_principal(state, &session).await?;
        if method.contains("Alert") {
            if method == "PreviewAlertRule" {
                check_write_binding(state, req, &session)?;
            }
            Ok(json!(
                super::alert_read(state, &principal, &session.token, method, &parse_body(req)?)
                    .await?
            ))
        } else {
            Ok(json!(
                super::monitor(
                    state,
                    &principal,
                    &session.token,
                    method,
                    &parse_body(req)?,
                    None
                )
                .await?
            ))
        }
    }
    .await;
    result.map_or_else(error, success)
}

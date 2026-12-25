//! Typed rule edits, explicit confirmation and isolated window evaluation.

mod state;

use std::collections::{HashMap, hash_map::Entry};

use time::{Duration, OffsetDateTime};

pub(super) use self::state::{Observation, State};
use super::repository::{self, Operator};
use crate::{
    domain::{ApiError, BusinessCode, invalid},
    modules::audit::domain::AuditWrite,
    proto::admin::v1::{AlertQuery, AlertResult, AlertRule, MonitorQuery, MonitorResult},
    service::{AppState, Principal, rfc3339},
};

pub(super) const SAVE: &str = "ObservabilityService/SaveAlertRule";
pub(super) const ENABLE: &str = "ObservabilityService/SetAlertRuleEnabled";

pub(super) fn source(rule: &AlertRule) -> &'static str {
    match rule.kind.as_str() {
        "postgres" => "postgres",
        "redis" => "redis",
        _ if !rule.rpc.is_empty() => "endpoint",
        _ if rule.audience == "all" => "dashboard",
        _ => "metrics",
    }
}

fn valid_id(id: &str) -> bool {
    id.len() == 32
        && id
            .bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
}

fn validate(rule: &AlertRule) -> Result<(), ApiError> {
    let allowed_metric = match rule.kind.as_str() {
        "http" => {
            if !matches!(
                rule.audience.as_str(),
                "all" | "admin" | "business" | "app" | "miniapp" | "device" | "other"
            ) || rule.rpc.len() > 128
                || !rule
                    .rpc
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b" -_./:{}".contains(&b))
                || rule.rpc.starts_with("ObservabilityService/")
            {
                return Err(invalid("rpc", "invalid"));
            }
            matches!(rule.metric.as_str(), "p95_ms" | "p99_ms" | "error_rate_pct")
        }
        "postgres" | "redis" if rule.audience.is_empty() && rule.rpc.is_empty() => {
            matches!(
                rule.metric.as_str(),
                "avg_ms" | "p95_ms" | "failure_rate_pct"
            ) || (rule.kind == "redis" && rule.metric == "memory_mb")
        }
        _ => return Err(invalid("kind", "invalid")),
    };
    if !allowed_metric {
        return Err(invalid("metric", "invalid"));
    }
    if rule.name.trim() != rule.name
        || !(1..=64).contains(&rule.name.chars().count())
        || rule.name.chars().any(char::is_control)
    {
        return Err(invalid("name", "invalid"));
    }
    if !matches!(rule.window_minutes, 5 | 15 | 60)
        || !(1..=60).contains(&rule.trigger_windows)
        || !(1..=60).contains(&rule.recovery_windows)
        || !(1..=1_000_000).contains(&rule.min_samples)
    {
        return Err(invalid("windowMinutes", "out_of_range"));
    }
    let max = if rule.metric.ends_with("_pct") {
        100.0
    } else {
        1e12
    };
    if !matches!(rule.comparator.as_str(), "gt" | "gte" | "lt" | "lte")
        || !rule.threshold.is_some_and(|t| (0.0..=max).contains(&t))
    {
        return Err(invalid("threshold", "invalid"));
    }
    Ok(())
}

fn method(query: &AlertQuery) -> Result<&'static str, ApiError> {
    if let Some(rule) = &query.rule {
        if !query.id.is_empty()
            || query.enabled
            || (query.expected_revision == 0 && !rule.id.is_empty())
            || (query.expected_revision > 0 && !valid_id(&rule.id))
        {
            return Err(invalid("id", "invalid"));
        }
        validate(rule)?;
        Ok(SAVE)
    } else if query.expected_revision > 0 && valid_id(&query.id) {
        Ok(ENABLE)
    } else {
        Err(invalid("id", "invalid"))
    }
}

fn measurement(rule: &AlertRule, data: Option<&MonitorResult>) -> (Observation, Option<f64>) {
    let Some(data) = data else {
        return (Observation::Unknown, None);
    };
    if data.truncated || !matches!(data.state.as_str(), "ok" | "no_data") {
        return (Observation::Unknown, None);
    }
    if data.state == "no_data" {
        return (Observation::Insufficient, None);
    }
    let Some(point) = data.summary.as_ref() else {
        return (Observation::Unknown, None);
    };
    let Some(count) = point.count.filter(|v| v.is_finite() && *v >= 0.0) else {
        return (Observation::Unknown, None);
    };
    if count < f64::from(rule.min_samples) {
        return (Observation::Insufficient, None);
    }
    let value = match rule.metric.as_str() {
        "avg_ms" => point.avg_ms,
        "p95_ms" => point.p95_ms,
        "p99_ms" => point.p99_ms,
        "error_rate_pct" => point.error_rate_pct,
        "failure_rate_pct" => point.failure_rate_pct,
        "memory_mb" => point.memory_bytes.map(|n| n / 1_048_576.0),
        _ => None,
    };
    let Some(v) = value
        .filter(|v| v.is_finite() && *v >= 0.0 && (!rule.metric.ends_with("_pct") || *v <= 100.0))
    else {
        return (Observation::Unknown, None);
    };
    let Some(threshold) = rule.threshold else {
        return (Observation::Unknown, None);
    };
    let exceeds = match rule.comparator.as_str() {
        "gt" => v > threshold,
        "gte" => v >= threshold,
        "lt" => v < threshold,
        "lte" => v <= threshold,
        _ => return (Observation::Unknown, None),
    };
    (
        if exceeds {
            Observation::Exceeded
        } else {
            Observation::Normal
        },
        Some(v),
    )
}

// Leave time for collector flushes before counting a completed minute.
fn window_end(now: OffsetDateTime) -> OffsetDateTime {
    let lagged = now - Duration::seconds(20);
    lagged
        .replace_second(0)
        .and_then(|t| t.replace_nanosecond(0))
        .unwrap_or(lagged)
}

fn query_for(rule: &AlertRule, end: OffsetDateTime) -> (&'static str, MonitorQuery) {
    let method = match source(rule) {
        "postgres" | "redis" => "GetDependency",
        "endpoint" | "metrics" => "GetEndpoint",
        _ => "GetOverview",
    };
    let query = MonitorQuery {
        from: rfc3339(end - Duration::minutes(i64::from(rule.window_minutes))),
        to: rfc3339(end),
        kind: if rule.kind == "http" {
            String::new()
        } else {
            rule.kind.clone()
        },
        audience: rule.audience.clone(),
        rpc: rule.rpc.clone(),
        ..MonitorQuery::default()
    };
    (method, query)
}

pub(crate) async fn list_alert_rules(
    state: &AppState,
    principal: &Principal,
    token: &str,
    query: &AlertQuery,
    _now: OffsetDateTime,
    _audit: Option<&AuditWrite>,
) -> Result<AlertResult, ApiError> {
    Operator::new(state, principal, token, false)?
        .list(query, false)
        .await
}

pub(crate) async fn list_alert_events(
    state: &AppState,
    principal: &Principal,
    token: &str,
    query: &AlertQuery,
    _now: OffsetDateTime,
    _audit: Option<&AuditWrite>,
) -> Result<AlertResult, ApiError> {
    Operator::new(state, principal, token, false)?
        .list(query, true)
        .await
}

pub(crate) async fn preview_alert_rule(
    state: &AppState,
    principal: &Principal,
    token: &str,
    query: &AlertQuery,
    _now: OffsetDateTime,
    _audit: Option<&AuditWrite>,
) -> Result<AlertResult, ApiError> {
    let actor = Operator::new(state, principal, token, true)?;
    let action = method(query)?;
    let draft = actor.draft(query).await?;
    let (read, input) = query_for(&draft, window_end(state.now()));
    let result = match super::read(state, read, &input).await {
        // A removed RPC must not prevent an authorized operator from disabling
        // an existing rule. Keep validating all edits and activations.
        Err(err)
            if err.code() == BusinessCode::InvalidField && (action != ENABLE || query.enabled) =>
        {
            return Err(err);
        }
        reply => reply.ok(),
    };
    let (observation, value) = measurement(&draft, result.as_ref());
    let confirmation = actor.issue(query, action).await?;
    Ok(AlertResult {
        state: observation.wire().to_owned(),
        rule: Some(draft),
        value,
        confirmation_id: confirmation,
        ..AlertResult::default()
    })
}

async fn write(
    state: &AppState,
    principal: &Principal,
    token: &str,
    query: &AlertQuery,
    action: &'static str,
    audit: Option<&AuditWrite>,
) -> Result<AlertResult, ApiError> {
    let actor = Operator::new(state, principal, token, true)?;
    if method(query)? != action {
        return Err(invalid("rule", "invalid"));
    }
    if !valid_id(&query.confirmation_id) {
        return Err(ApiError::new(BusinessCode::ConfirmationRequired));
    }
    actor
        .save(query, action, audit.ok_or_else(ApiError::internal)?)
        .await
}

pub(crate) async fn save_alert_rule(
    state: &AppState,
    principal: &Principal,
    token: &str,
    query: &AlertQuery,
    _now: OffsetDateTime,
    audit: Option<&AuditWrite>,
) -> Result<AlertResult, ApiError> {
    write(state, principal, token, query, SAVE, audit).await
}

pub(crate) async fn set_alert_rule_enabled(
    state: &AppState,
    principal: &Principal,
    token: &str,
    query: &AlertQuery,
    _now: OffsetDateTime,
    audit: Option<&AuditWrite>,
) -> Result<AlertResult, ApiError> {
    write(state, principal, token, query, ENABLE, audit).await
}

// Once three consecutive upstream calls fail, short-circuit the remaining
// uncached reads for this window. Missing data never counts as recovery.
async fn budgeted(
    failures: &mut u8,
    read: impl Future<Output = Result<MonitorResult, ApiError>>,
) -> Option<MonitorResult> {
    if *failures >= 3 {
        return None;
    }
    let result = read.await;
    if matches!(&result, Err(e) if e.code()==BusinessCode::ServiceUnavailable) {
        *failures += 1;
    } else if result.is_ok() {
        *failures = 0;
    }
    result.ok()
}

/// Evaluates opted-in rules only. Never starts an incident or sends a notification.
pub(crate) async fn run(state: &AppState) {
    let mut interval = tokio::time::interval(std::time::Duration::from_secs(5));
    interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    let mut cache = HashMap::new();
    let mut previous = None;
    let mut failures = 0;
    loop {
        interval.tick().await;
        let end = window_end(state.now());
        if previous != Some(end) {
            cache.clear();
            failures = 0;
            previous = Some(end);
        }
        for _ in 0..8 {
            let lease = match repository::claim(end).await {
                Ok(Some(lease)) => lease,
                Ok(None) => break,
                Err(_) => {
                    tracing::warn!(name:"wearbase.alert.claim.failed","could not lease threshold evaluation");
                    break;
                }
            };
            let (method, input) = query_for(&lease.rule, end);
            let key = (
                input.kind.clone(),
                input.audience.clone(),
                input.rpc.clone(),
                lease.rule.window_minutes,
            );
            let data = match cache.entry(key) {
                Entry::Occupied(entry) => entry.into_mut(),
                Entry::Vacant(entry) => entry.insert(
                    budgeted(
                        &mut failures,
                        super::runtime::evaluate(state, method, &input),
                    )
                    .await,
                ),
            };
            let (observation, value) = measurement(&lease.rule, data.as_ref());
            if repository::finish(
                &lease,
                observation,
                value,
                state.monitoring.delivery_enabled,
            )
            .await
            .is_err()
            {
                tracing::warn!(name:"wearbase.alert.evaluation.failed","could not persist threshold evaluation");
                break;
            }
        }
    }
}

#[cfg(test)]
mod tests;

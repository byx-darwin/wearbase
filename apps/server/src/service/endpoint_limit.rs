//! Resolves admin interface quotas and manages revisioned overrides.

use time::{Duration, OffsetDateTime};

use super::{AppConfig, AppState, Principal, security::write_auth};
use crate::{
    domain::{
        ApiError, BusinessCode, FieldError, Permission,
        endpoint_limit::{ENDPOINTS, Endpoint, EndpointQuota, EndpointRule},
    },
    proto::admin::v1,
};

const MANAGE: &[Permission] = &[Permission::RateLimitManage];

fn invalid(field: &'static str, reason: &'static str) -> ApiError {
    ApiError::invalid_field(vec![FieldError { field, reason }])
}

fn endpoint(name: &str) -> Result<Endpoint, ApiError> {
    Endpoint::parse(name).ok_or_else(|| invalid("endpoint", "unknown_endpoint"))
}

fn require_manager(principal: &Principal) -> Result<(), ApiError> {
    if !principal.can(Permission::RateLimitManage) {
        return Err(ApiError::new(BusinessCode::PermissionDenied));
    }
    Ok(())
}

fn fallback(config: &AppConfig) -> EndpointQuota {
    EndpointQuota {
        max_requests: u32::try_from(config.rate_limit).unwrap_or(u32::MAX),
        window_seconds: u32::try_from(config.rate_window.whole_seconds().max(1))
            .unwrap_or(u32::MAX),
    }
}

fn view(config: &AppConfig, endpoint: Endpoint, rule: EndpointRule) -> v1::RateLimitRuleItem {
    let quota = rule.quota.unwrap_or_else(|| fallback(config));
    v1::RateLimitRuleItem {
        endpoint: endpoint.name().to_owned(),
        max_requests: quota.max_requests,
        window_seconds: quota.window_seconds,
        revision: rule.revision,
        inherited: rule.quota.is_none(),
    }
}

pub(crate) async fn check(
    state: &AppState,
    endpoint: Endpoint,
    now: OffsetDateTime,
) -> Result<(), ApiError> {
    let rule = state.store.endpoint_rule(endpoint).await?;
    let quota = rule.quota.unwrap_or_else(|| fallback(&state.config));
    let namespace = format!(
        "{}:endpoint:{}:r{}:{}:{}",
        state.config.rate_limit_namespace,
        endpoint.name(),
        rule.revision,
        quota.max_requests,
        quota.window_seconds,
    );
    let decision = state
        .ratelimiter
        .check_quota(
            &namespace,
            u64::from(quota.max_requests),
            Duration::seconds(i64::from(quota.window_seconds)),
            now,
        )
        .await?;
    if decision.allowed {
        Ok(())
    } else {
        Err(ApiError::endpoint_rate_limited(
            decision.retry_after_seconds,
        ))
    }
}

pub(crate) async fn list_rules(
    state: &AppState,
    principal: &Principal,
    token: &str,
) -> Result<v1::ListRateLimitRulesResponse, ApiError> {
    require_manager(principal)?;
    let auth = write_auth(principal, token, MANAGE);
    let rules = state
        .store
        .list_endpoint_rules(&auth, state.clock.as_ref())
        .await?;
    let items = ENDPOINTS
        .iter()
        .copied()
        .map(|endpoint| {
            view(
                &state.config,
                endpoint,
                rules.get(&endpoint).copied().unwrap_or_default(),
            )
        })
        .collect();
    Ok(v1::ListRateLimitRulesResponse { items })
}

pub(crate) async fn get_rule(
    state: &AppState,
    principal: &Principal,
    token: &str,
    request: &v1::GetRateLimitRuleRequest,
) -> Result<v1::RateLimitRuleItem, ApiError> {
    require_manager(principal)?;
    let endpoint = endpoint(&request.endpoint)?;
    let auth = write_auth(principal, token, MANAGE);
    let rules = state
        .store
        .list_endpoint_rules(&auth, state.clock.as_ref())
        .await?;
    Ok(view(
        &state.config,
        endpoint,
        rules.get(&endpoint).copied().unwrap_or_default(),
    ))
}

pub(crate) async fn set_rule(
    state: &AppState,
    principal: &Principal,
    token: &str,
    request: &v1::SetRateLimitRuleRequest,
) -> Result<v1::RateLimitRuleItem, ApiError> {
    require_manager(principal)?;
    let endpoint = endpoint(&request.endpoint)?;
    let expected = request
        .expected_revision
        .filter(|revision| *revision >= 0)
        .ok_or_else(|| invalid("expectedRevision", "invalid"))?;
    let quota = if request.reset_to_default {
        if request.max_requests != 0 || request.window_seconds != 0 {
            return Err(invalid("resetToDefault", "conflicting_fields"));
        }
        None
    } else {
        if !(1..=1_000_000).contains(&request.max_requests) {
            return Err(invalid("maxRequests", "out_of_range"));
        }
        if !(1..=3600).contains(&request.window_seconds) {
            return Err(invalid("windowSeconds", "out_of_range"));
        }
        Some(EndpointQuota {
            max_requests: request.max_requests,
            window_seconds: request.window_seconds,
        })
    };
    let auth = write_auth(principal, token, MANAGE);
    let rule = state
        .store
        .set_endpoint_rule(endpoint, quota, expected, &auth, state.clock.as_ref())
        .await?;
    Ok(view(&state.config, endpoint, rule))
}

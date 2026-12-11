//! Resolves admin quota windows and manages revisioned endpoint and user rules.

use std::num::NonZeroU64;

use time::OffsetDateTime;
use wearbase_server_support::rate_limit::{Bucket, Quota as CounterQuota};

use super::{AppConfig, AppState, Principal, security::write_auth};
use crate::{
    domain::{
        ApiError, BusinessCode, FieldError, Permission,
        quota::{ENDPOINTS, Endpoint, Quota, QuotaRule, RuleTarget},
    },
    proto::admin::v1,
};

const MANAGE: &[Permission] = &[Permission::RateLimitManage];

fn invalid(field: &'static str, reason: &'static str) -> ApiError {
    ApiError::invalid_field(vec![FieldError { field, reason }])
}

fn target<'a>(endpoint: &str, user_id: Option<&'a str>) -> Result<RuleTarget<'a>, ApiError> {
    if let Some(id) = user_id {
        if !endpoint.is_empty() {
            return Err(invalid("userId", "conflicting_target"));
        }
        if !super::iam::valid_user_id(id) {
            return Err(invalid("userId", "invalid"));
        }
        return Ok(RuleTarget::User(id));
    }
    Endpoint::parse(endpoint)
        .map(RuleTarget::Endpoint)
        .ok_or_else(|| invalid("endpoint", "unknown_endpoint"))
}

fn require_manager(principal: &Principal) -> Result<(), ApiError> {
    if !principal.can(Permission::RateLimitManage) {
        return Err(ApiError::new(BusinessCode::PermissionDenied));
    }
    Ok(())
}

fn fallback(config: &AppConfig) -> Quota {
    Quota {
        max_requests: u32::try_from(config.rate_limit).unwrap_or(u32::MAX),
        window_seconds: u32::try_from(config.rate_window.whole_seconds().max(1))
            .unwrap_or(u32::MAX),
    }
}

fn view(config: &AppConfig, target: RuleTarget<'_>, rule: QuotaRule) -> v1::RateLimitRuleItem {
    let (endpoint, user_id, default) = match target {
        RuleTarget::Endpoint(endpoint) => (endpoint.name().to_owned(), None, fallback(config)),
        RuleTarget::User(id) => (
            String::new(),
            Some(id.to_owned()),
            Quota {
                max_requests: 0,
                window_seconds: 0,
            },
        ),
    };
    let quota = rule.quota.unwrap_or(default);
    v1::RateLimitRuleItem {
        endpoint,
        user_id,
        max_requests: quota.max_requests,
        window_seconds: quota.window_seconds,
        revision: rule.revision,
        inherited: rule.quota.is_none(),
    }
}

fn counter_namespace(
    config: &AppConfig,
    kind: &str,
    id: &str,
    revision: i64,
    quota: Quota,
) -> String {
    format!(
        "{}:{kind}:{id}:r{revision}:{}:{}",
        config.rate_limit_namespace, quota.max_requests, quota.window_seconds
    )
}

fn bucket(namespace: &str, quota: Quota) -> Result<Bucket<'_>, ApiError> {
    let window = NonZeroU64::new(u64::from(quota.window_seconds))
        .ok_or_else(|| ApiError::new(BusinessCode::ServiceUnavailable))?;
    Ok(Bucket::new(
        namespace,
        CounterQuota::new(u64::from(quota.max_requests), window),
    ))
}

pub(crate) async fn check(
    state: &AppState,
    endpoint: Endpoint,
    token: Option<&str>,
    now: OffsetDateTime,
) -> Result<(), ApiError> {
    let rules = state.store.request_rules(endpoint, token, now).await?;
    let quota = rules
        .endpoint
        .quota
        .unwrap_or_else(|| fallback(&state.config));
    let namespace = counter_namespace(
        &state.config,
        "endpoint",
        endpoint.name(),
        rules.endpoint.revision,
        quota,
    );
    let personal = rules.personal.and_then(|(user_id, rule)| {
        rule.quota.map(|quota| {
            (
                counter_namespace(&state.config, "user", &user_id, rule.revision, quota),
                quota,
            )
        })
    });
    let personal = personal
        .as_ref()
        .map(|(namespace, quota)| bucket(namespace, *quota))
        .transpose()?;
    state
        .ratelimiter
        .check_buckets(bucket(&namespace, quota)?, personal, now)
        .await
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
                RuleTarget::Endpoint(endpoint),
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
    let target = target(&request.endpoint, request.user_id.as_deref())?;
    let auth = write_auth(principal, token, MANAGE);
    let rule = state
        .store
        .get_quota_rule(target, &auth, state.clock.as_ref())
        .await?;
    Ok(view(&state.config, target, rule))
}

pub(crate) async fn set_rule(
    state: &AppState,
    principal: &Principal,
    token: &str,
    request: &v1::SetRateLimitRuleRequest,
) -> Result<v1::RateLimitRuleItem, ApiError> {
    require_manager(principal)?;
    let target = target(&request.endpoint, request.user_id.as_deref())?;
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
        Some(Quota {
            max_requests: request.max_requests,
            window_seconds: request.window_seconds,
        })
    };
    let auth = write_auth(principal, token, MANAGE);
    let rule = state
        .store
        .set_quota_rule(target, quota, expected, &auth, state.clock.as_ref())
        .await?;
    Ok(view(&state.config, target, rule))
}

//! Resolves admin quota windows and manages revisioned endpoint and user rules.

use std::{fmt::Write as _, num::NonZeroU64};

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

fn effective_quota(config: &AppConfig, stored: Option<Quota>) -> Quota {
    stored.unwrap_or_else(|| Quota {
        max_requests: u32::try_from(config.rate_limit).unwrap_or(u32::MAX),
        window_seconds: u32::try_from(config.rate_window.whole_seconds().max(1))
            .unwrap_or(u32::MAX),
    })
}

fn default_view(config: &AppConfig, rule: QuotaRule) -> v1::RateLimitDefaultItem {
    let quota = effective_quota(config, rule.quota);
    v1::RateLimitDefaultItem {
        max_requests: quota.max_requests,
        window_seconds: quota.window_seconds,
        revision: rule.revision,
    }
}

fn view(default: Quota, target: RuleTarget<'_>, rule: QuotaRule) -> v1::RateLimitRuleItem {
    let (endpoint, user_id, default) = match target {
        RuleTarget::Endpoint(endpoint) => (endpoint.name().to_owned(), None, default),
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
    let quota = effective_quota(&state.config, rules.endpoint.quota.or(rules.default.quota));
    let mut namespace = counter_namespace(
        &state.config,
        "endpoint",
        endpoint.name(),
        rules.endpoint.revision,
        quota,
    );
    if rules.endpoint.quota.is_none() && rules.default.revision > 0 {
        // Only inherited endpoints advance when the shared default is changed.
        write!(&mut namespace, ":default-r{}", rules.default.revision)
            .map_err(|_| ApiError::internal())?;
    }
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
        .await?;
    if rules.rpc_allowed {
        Ok(())
    } else {
        Err(ApiError::new(BusinessCode::PermissionDenied))
    }
}

pub(crate) async fn list_rules(
    state: &AppState,
    principal: &Principal,
    token: &str,
) -> Result<v1::ListRateLimitRulesResponse, ApiError> {
    require_manager(principal)?;
    let auth = write_auth(principal, token, MANAGE);
    let (rules, default) = state
        .store
        .list_endpoint_rules(&auth, state.clock.as_ref())
        .await?;
    let inherited = effective_quota(&state.config, default.quota);
    let items = ENDPOINTS
        .iter()
        .copied()
        .map(|endpoint| {
            view(
                inherited,
                RuleTarget::Endpoint(endpoint),
                rules.get(&endpoint).copied().unwrap_or_default(),
            )
        })
        .collect();
    Ok(v1::ListRateLimitRulesResponse {
        items,
        default_rule: Some(default_view(&state.config, default)),
    })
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
    Ok(view(
        effective_quota(&state.config, rule.default.quota),
        target,
        rule.rule,
    ))
}

pub(crate) async fn set_rule(
    state: &AppState,
    principal: &Principal,
    token: &str,
    request: &v1::SetRateLimitRuleRequest,
) -> Result<v1::RateLimitRuleItem, ApiError> {
    require_manager(principal)?;
    let target = target(&request.endpoint, request.user_id.as_deref())?;
    let expected = expected_revision(request.expected_revision)?;
    let quota = if request.reset_to_default {
        if request.max_requests != 0 || request.window_seconds != 0 {
            return Err(invalid("resetToDefault", "conflicting_fields"));
        }
        None
    } else {
        Some(validate_quota(
            request.max_requests,
            request.window_seconds,
        )?)
    };
    let auth = write_auth(principal, token, MANAGE);
    let rule = state
        .store
        .set_quota_rule(target, quota, expected, &auth, state.clock.as_ref())
        .await?;
    Ok(view(
        effective_quota(&state.config, rule.default.quota),
        target,
        rule.rule,
    ))
}

pub(crate) async fn set_default_rule(
    state: &AppState,
    principal: &Principal,
    token: &str,
    request: &v1::SetDefaultRateLimitRuleRequest,
) -> Result<v1::RateLimitDefaultItem, ApiError> {
    require_manager(principal)?;
    let expected = expected_revision(request.expected_revision)?;
    let quota = validate_quota(request.max_requests, request.window_seconds)?;
    let auth = write_auth(principal, token, MANAGE);
    let rule = state
        .store
        .set_default_quota_rule(quota, expected, &auth, state.clock.as_ref())
        .await?;
    Ok(default_view(&state.config, rule))
}

fn expected_revision(revision: Option<i64>) -> Result<i64, ApiError> {
    revision
        .filter(|revision| *revision >= 0)
        .ok_or_else(|| invalid("expectedRevision", "invalid"))
}

fn validate_quota(max_requests: u32, window_seconds: u32) -> Result<Quota, ApiError> {
    if !(1..=1_000_000).contains(&max_requests) {
        return Err(invalid("maxRequests", "out_of_range"));
    }
    if !(1..=3600).contains(&window_seconds) {
        return Err(invalid("windowSeconds", "out_of_range"));
    }
    Ok(Quota {
        max_requests,
        window_seconds,
    })
}

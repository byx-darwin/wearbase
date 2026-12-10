//! Runtime settings parsed from the deployment environment.

use anyhow::Result;
use laravel::config::Env;

use crate::service::{AppConfig, RateLimitStore, parse_enterprise_provider, rate_limit_namespace};

/// Builds the single-app runtime configuration from the environment, failing
/// closed on an unknown or unsafe channel configuration.
pub(crate) fn from_env(env: &Env) -> Result<AppConfig> {
    let mut config = AppConfig::default();

    let provider_raw = env.get::<String>("ENTERPRISE_PROVIDER");
    let (enterprise, test_identities) = parse_enterprise_provider(provider_raw.as_deref())
        .map_err(|message| anyhow::anyhow!("{message}"))?;
    if test_identities && !is_test_environment(env) {
        anyhow::bail!(
            "ENTERPRISE_PROVIDER=mock is only allowed in APP_ENV=testing/local/development"
        );
    }
    config.enterprise = enterprise;
    config.test_identities = test_identities;

    if let Some(limit) = env.get::<String>("RATE_LIMIT") {
        config.rate_limit = u64::from(
            limit
                .parse::<u32>()
                .map_err(|_| anyhow::anyhow!("RATE_LIMIT must be a nonnegative 32-bit integer"))?,
        );
    }
    if let Some(window) = env.get::<String>("RATE_WINDOW_SECONDS") {
        let seconds = window.parse::<std::num::NonZeroU32>().map_err(|_| {
            anyhow::anyhow!("RATE_WINDOW_SECONDS must be an integer from 1 through 4294967295")
        })?;
        config.rate_window = time::Duration::seconds(i64::from(seconds.get()));
    }
    if let Some(value) = env.get::<String>("AUDIT_RETENTION_DAYS") {
        let days = value
            .parse::<i64>()
            .ok()
            .filter(|days| (1..=365).contains(days));
        let Some(days) = days else {
            anyhow::bail!("AUDIT_RETENTION_DAYS must be an integer from 1 through 365");
        };
        config.audit_retention = time::Duration::days(days);
    }
    if let Some(sensitive) = env.get::<bool>("SENSITIVE_CONFIRMATION") {
        config.sensitive_confirmation = sensitive;
    }
    if let Some(review) = env.get::<bool>("REVIEW_CONFIRMATION") {
        config.review_confirmation = review;
    }
    if let Some(secure) = env.get::<bool>("SESSION_SECURE_COOKIE") {
        config.secure_cookies = secure;
    }
    config.public_origin = env
        .get::<String>("PUBLIC_ORIGIN")
        .or_else(|| env.get::<String>("APP_URL"))
        .map(|origin| origin.trim_end_matches('/').to_owned());
    config.rate_limit_store = match env.get::<String>("RATE_LIMIT_STORE").as_deref() {
        Some("memory") => RateLimitStore::Memory,
        Some("redis") => RateLimitStore::Redis,
        Some(other) => {
            anyhow::bail!("unknown RATE_LIMIT_STORE `{other}` (expected `memory` or `redis`)")
        }
        None if is_test_environment(env) => RateLimitStore::Memory,
        None => RateLimitStore::Redis,
    };
    config.persistent_store = match env.get::<String>("STORE_DRIVER").as_deref() {
        Some("memory") => false,
        Some("sql" | "postgres") => true,
        Some(other) => {
            anyhow::bail!("unknown STORE_DRIVER `{other}` (expected `memory` or `sql`)")
        }
        None => !is_test_environment(env),
    };
    // The interface rate-limit namespace is derived from the trusted deployment
    // environment (or an explicit RATE_LIMIT_NAMESPACE), never from request
    // parameters, so environments sharing a Redis never cross-count.
    let app_env = env
        .get::<String>("APP_ENV")
        .unwrap_or_else(|| "production".to_owned());
    config.rate_limit_namespace = env
        .get::<String>("RATE_LIMIT_NAMESPACE")
        .unwrap_or_else(|| rate_limit_namespace(Some(&app_env)));
    Ok(config)
}

/// Whether the deployment runs in an environment where test identities may be
/// enabled.
fn is_test_environment(env: &Env) -> bool {
    matches!(
        env.get::<String>("APP_ENV").as_deref(),
        Some("testing" | "local" | "development")
    )
}

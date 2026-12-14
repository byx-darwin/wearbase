//! Application services implementing the v0.1 backend behaviors.
//!
//! The service layer is transport-independent: it validates input, enforces
//! authentication and authorization, and mutates the [`Store`]. The HTTP layer
//! in [`crate::api`] maps requests onto these methods and shapes the wire
//! envelope.

pub mod access;
pub(crate) mod agent;
pub(crate) mod audit;
pub mod auth;
pub(crate) mod departments;
pub(crate) mod dispatch;
pub(crate) mod guards;
pub mod iam;
pub(crate) mod integration;
pub(crate) mod menu_rules;
pub(crate) mod ops_admin;
pub(crate) mod profile_email;
pub(crate) mod quota;
pub mod security;
pub(crate) mod user_directory;

use std::{fmt, sync::Arc};

use time::{Duration, OffsetDateTime};

use crate::{
    domain::{ApiError, EnterpriseProvider, FieldError, Permission, RateLimiter},
    store::Store,
};

/// Which backend the interface rate-limit counters use.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RateLimitStore {
    /// In-process bucket; the deterministic test/local backend.
    Memory,
    /// Redis bucket shared across instances.
    Redis,
}

/// A test-controllable clock.
pub trait Clock: Send + Sync + fmt::Debug {
    /// The current instant in UTC.
    fn now_utc(&self) -> OffsetDateTime;
}

/// The real system clock.
#[derive(Debug, Default)]
pub struct SystemClock;

impl Clock for SystemClock {
    fn now_utc(&self) -> OffsetDateTime {
        OffsetDateTime::now_utc()
    }
}

/// A frozen clock for deterministic tests.
#[derive(Debug)]
pub struct FixedClock {
    now: std::sync::Mutex<OffsetDateTime>,
}

impl FixedClock {
    /// Creates a clock frozen at `now`.
    #[must_use]
    pub fn new(now: OffsetDateTime) -> Self {
        Self {
            now: std::sync::Mutex::new(now),
        }
    }

    /// Advances the frozen clock by `duration`.
    pub fn advance(&self, duration: Duration) {
        *self
            .now
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) += duration;
    }
}

impl Clock for FixedClock {
    fn now_utc(&self) -> OffsetDateTime {
        *self
            .now
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }
}

/// Runtime configuration for the single `WearBase` app context.
#[derive(Debug, Clone)]
#[allow(
    clippy::struct_excessive_bools,
    reason = "each boolean maps a distinct deployment flag from the environment"
)]
pub struct AppConfig {
    /// The single enabled enterprise channel; `None` disables authentication
    /// (fail-closed) until exactly one channel is configured.
    pub enterprise: Option<EnterpriseProvider>,
    /// Whether the deterministic fixture identities may be used. Only enabled
    /// for explicit local/test deployments; production never sets this.
    pub test_identities: bool,
    /// Requests allowed per rate-limit window.
    pub rate_limit: u64,
    /// Rate-limit window length.
    pub rate_window: Duration,
    /// Backend for the interface rate-limit counters.
    pub rate_limit_store: RateLimitStore,
    /// The interface rate-limit namespace. Derived from the trusted deployment
    /// environment so instances sharing one Redis never share counters with a
    /// different environment; never read from request parameters.
    pub rate_limit_namespace: String,
    /// Whether durable data persists to PostgreSQL (false selects the memory
    /// test backend).
    pub persistent_store: bool,
    /// Session lifetime.
    pub session_ttl: Duration,
    /// Login challenge lifetime.
    pub challenge_ttl: Duration,
    /// Login state lifetime.
    pub state_ttl: Duration,
    /// Application proof lifetime.
    pub proof_ttl: Duration,
    /// Confirmation token lifetime.
    pub confirmation_ttl: Duration,
    /// Maximum age of sensitive-operation audit events.
    pub audit_retention: Duration,
    /// Whether `SetRolePermissions` and `AssignRole` require confirmation.
    pub sensitive_confirmation: bool,
    /// Whether `Review` requires confirmation.
    pub review_confirmation: bool,
    /// Whether the session cookie carries the `Secure` attribute.
    pub secure_cookies: bool,
    /// The public origin browsers use for the admin surface. Write requests
    /// must present a matching `Origin` header; `None` fails closed.
    pub public_origin: Option<String>,
}

impl Default for AppConfig {
    fn default() -> Self {
        Self {
            enterprise: None,
            test_identities: false,
            rate_limit: 100,
            rate_window: Duration::seconds(60),
            rate_limit_store: RateLimitStore::Memory,
            rate_limit_namespace: "wearbase.admin.v1".to_owned(),
            persistent_store: false,
            session_ttl: Duration::seconds(3600),
            challenge_ttl: Duration::seconds(300),
            state_ttl: Duration::seconds(300),
            proof_ttl: Duration::seconds(300),
            confirmation_ttl: Duration::seconds(120),
            audit_retention: Duration::days(90),
            sensitive_confirmation: true,
            review_confirmation: false,
            secure_cookies: true,
            public_origin: None,
        }
    }
}

/// Resolves the enterprise channel configuration from the `ENTERPRISE_PROVIDER`
/// string.
///
/// Returns the enabled channel and whether the deterministic test identities are
/// allowed. An absent value disables authentication; an unknown value is an
/// error so a misconfigured deployment fails closed instead of silently
/// enabling a channel.
///
/// # Errors
///
/// Returns a message describing the invalid value for an unknown channel name.
pub fn parse_enterprise_provider(
    raw: Option<&str>,
) -> Result<(Option<EnterpriseProvider>, bool), String> {
    let Some(raw) = raw else {
        return Ok((None, false));
    };
    match raw.to_ascii_lowercase().as_str() {
        "feishu" => Ok((Some(EnterpriseProvider::Feishu), false)),
        "dingtalk" => Ok((Some(EnterpriseProvider::Dingtalk), false)),
        "wecom" | "wecom_work" => Ok((Some(EnterpriseProvider::Wecom), false)),
        // The deterministic fixture channel is Feishu; `mock`/`test` only opt
        // into the test identities and are rejected outside test environments.
        "mock" | "test" => Ok((Some(EnterpriseProvider::Feishu), true)),
        other => Err(format!(
            "unknown ENTERPRISE_PROVIDER `{other}` (expected feishu, dingtalk, wecom, or mock)"
        )),
    }
}

/// Derives the Redis namespace from the trusted deployment environment.
/// Instances in the same environment share one counter per interface.
#[must_use]
pub fn rate_limit_namespace(app_env: Option<&str>) -> String {
    match app_env {
        Some(env) if !env.is_empty() => format!("wearbase.admin.v1:{env}"),
        _ => "wearbase.admin.v1".to_owned(),
    }
}

/// Shared application state injected into every handler.
#[derive(Debug)]
pub struct AppState {
    /// Runtime configuration.
    pub config: AppConfig,
    /// Persistence.
    pub store: Store,
    /// Single-app rate limiter.
    pub ratelimiter: RateLimiter,
    /// Enterprise identity verifier.
    pub verifier: Arc<dyn crate::domain::IdentityVerifier>,
    /// Clock.
    pub clock: Arc<dyn Clock>,
    pub(crate) integrations: Arc<crate::integrations::IntegrationRuntime>,
}

impl AppState {
    /// Creates the shared state with a fresh in-memory store and a memory
    /// rate-limit bucket, for tests and single-instance local runs.
    #[must_use]
    pub fn new(
        config: AppConfig,
        verifier: Arc<dyn crate::domain::IdentityVerifier>,
        clock: Arc<dyn Clock>,
    ) -> Self {
        let ratelimiter = RateLimiter::memory(config.rate_limit, config.rate_window);
        Self {
            config,
            store: Store::memory(),
            ratelimiter,
            verifier,
            clock,
            integrations: Arc::default(),
        }
    }

    /// Creates the shared state with an explicit store and rate limiter, used by
    /// the runtime to select the SQL persistence backend and Redis bucket.
    #[must_use]
    pub fn with_store(
        config: AppConfig,
        verifier: Arc<dyn crate::domain::IdentityVerifier>,
        clock: Arc<dyn Clock>,
        store: Store,
        ratelimiter: RateLimiter,
    ) -> Self {
        Self {
            config,
            store,
            ratelimiter,
            verifier,
            clock,
            integrations: Arc::default(),
        }
    }

    /// The current instant from the injectable clock.
    #[must_use]
    pub fn now(&self) -> OffsetDateTime {
        self.clock.now_utc()
    }
}

/// An authenticated principal derived from a valid session.
#[derive(Debug, Clone)]
pub struct Principal {
    /// Authenticated user id.
    pub user_id: String,
    /// Effective permission snapshot.
    pub permissions: Vec<Permission>,
}

impl Principal {
    /// Whether the principal holds `permission`.
    #[must_use]
    pub fn can(&self, permission: Permission) -> bool {
        self.permissions.contains(&permission)
    }
}

/// Resolves a principal from a session using the user's current role grants.
///
/// Authorization is evaluated against live permissions rather than the
/// login-time snapshot, so revoking a role takes effect on the next request
/// even while the session remains valid.
///
/// # Errors
///
/// Returns `service_unavailable` when the store cannot read the live permission
/// set, so a degraded authorization read is never mistaken for an empty
/// permission set (which would surface as a misleading `403`).
pub async fn resolve_principal(
    state: &AppState,
    session: &crate::store::SessionRecord,
) -> Result<Principal, ApiError> {
    Ok(Principal {
        user_id: session.user_id.clone(),
        permissions: state.store.permissions_for_user(&session.user_id).await?,
    })
}

/// Formats an instant as UTC RFC 3339 (`2030-01-01T01:00:00Z`).
#[must_use]
pub(crate) fn rfc3339(instant: OffsetDateTime) -> String {
    use time::format_description::well_known::Rfc3339;
    instant
        .format(&Rfc3339)
        .unwrap_or_else(|_| "1970-01-01T00:00:00Z".to_owned())
}

/// Parses the common list paging parameters into a bounded `(page_size, offset)`.
///
/// `page_size == 0` selects the default; values above the server maximum are
/// clamped. A non-numeric or negative cursor is a field error.
pub(crate) fn page_params(page_size: i32, page_token: &str) -> Result<(usize, usize), ApiError> {
    const DEFAULT_PAGE_SIZE: usize = 20;
    const MAX_PAGE_SIZE: usize = 100;

    let size = match page_size.cmp(&0) {
        std::cmp::Ordering::Equal => DEFAULT_PAGE_SIZE,
        std::cmp::Ordering::Less => {
            return Err(ApiError::invalid_field(vec![FieldError {
                field: "pageSize",
                reason: "invalid",
            }]));
        }
        std::cmp::Ordering::Greater => usize::try_from(page_size)
            .unwrap_or(usize::MAX)
            .min(MAX_PAGE_SIZE),
    };
    let offset = if page_token.is_empty() {
        0
    } else {
        page_token.parse::<usize>().map_err(|_| {
            ApiError::invalid_field(vec![FieldError {
                field: "pageToken",
                reason: "invalid",
            }])
        })?
    };
    Ok((size, offset))
}

#[cfg(test)]
mod tests {
    // Test code may surface assertion failures directly.
    #![allow(clippy::expect_used, clippy::unwrap_used, reason = "test assertions")]

    use super::*;

    #[test]
    fn test_should_parse_enterprise_provider_fail_closed() {
        // Absent disables authentication.
        assert_eq!(parse_enterprise_provider(None).unwrap(), (None, false));
        // Unknown values are an error, never a silent fallback.
        assert!(parse_enterprise_provider(Some("github")).is_err());
        assert!(parse_enterprise_provider(Some("")).is_err());
        // Real channels disable test identities.
        assert_eq!(
            parse_enterprise_provider(Some("feishu")).unwrap(),
            (Some(EnterpriseProvider::Feishu), false)
        );
        assert_eq!(
            parse_enterprise_provider(Some("dingtalk")).unwrap(),
            (Some(EnterpriseProvider::Dingtalk), false)
        );
        assert_eq!(
            parse_enterprise_provider(Some("wecom")).unwrap(),
            (Some(EnterpriseProvider::Wecom), false)
        );
        // Mock/test enables test identities on the fixture channel.
        assert_eq!(
            parse_enterprise_provider(Some("mock")).unwrap(),
            (Some(EnterpriseProvider::Feishu), true)
        );
    }

    #[test]
    fn test_should_bound_and_validate_page_params() {
        assert_eq!(page_params(0, "").unwrap(), (20, 0));
        assert_eq!(page_params(5, "3").unwrap(), (5, 3));
        assert_eq!(page_params(1000, "").unwrap(), (100, 0));
        assert!(page_params(-1, "").is_err());
        assert!(page_params(20, "not-a-number").is_err());
    }

    #[test]
    fn test_should_derive_rate_limit_namespace_from_environment() {
        // Same environment → identical namespace (shared bucket across instances).
        assert_eq!(
            rate_limit_namespace(Some("production")),
            "wearbase.admin.v1:production"
        );
        assert_eq!(
            rate_limit_namespace(Some("production")),
            rate_limit_namespace(Some("production"))
        );
        // Different environments → different namespaces (independent buckets).
        assert_ne!(
            rate_limit_namespace(Some("production")),
            rate_limit_namespace(Some("staging"))
        );
        // Absent environment falls back to the un-suffixed baseline.
        assert_eq!(rate_limit_namespace(None), "wearbase.admin.v1");
        assert_eq!(rate_limit_namespace(Some("")), "wearbase.admin.v1");
    }
}

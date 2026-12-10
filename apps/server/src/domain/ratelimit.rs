//! Fixed-window request counters for in-process testing and shared Redis.

use std::{collections::HashMap, sync::Mutex};

use time::{Duration as TimeDuration, OffsetDateTime};

use crate::domain::{ApiError, BusinessCode};

/// The outcome of a rate-limit check.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RateLimitDecision {
    /// Whether the request is allowed.
    pub allowed: bool,
    /// Whole seconds until the window resets, when the request is denied.
    pub retry_after_seconds: Option<u64>,
}

impl RateLimitDecision {
    fn allowed() -> Self {
        Self {
            allowed: true,
            retry_after_seconds: None,
        }
    }

    fn denied(retry_after_seconds: u64) -> Self {
        Self {
            allowed: false,
            retry_after_seconds: Some(retry_after_seconds),
        }
    }
}

/// A fixed-window limiter keyed by namespace, held in process memory.
#[derive(Debug)]
pub struct MemoryRateLimiter {
    limit: u64,
    window: TimeDuration,
    counters: Mutex<MemoryCounters>,
}

#[derive(Debug, Default)]
struct MemoryCounters {
    windows: HashMap<String, Window>,
    last_pruned: Option<OffsetDateTime>,
}

#[derive(Debug)]
struct Window {
    deadline: OffsetDateTime,
    count: u64,
}

impl MemoryRateLimiter {
    /// Creates a limiter allowing `limit` requests per `window`.
    #[must_use]
    pub fn new(limit: u64, window: TimeDuration) -> Self {
        Self {
            limit,
            window,
            counters: Mutex::new(MemoryCounters::default()),
        }
    }

    /// Checks and records one request in `namespace` at instant `now`.
    #[must_use]
    pub fn check(&self, namespace: &str, now: OffsetDateTime) -> RateLimitDecision {
        self.check_quota(namespace, self.limit, self.window, now)
    }

    fn check_quota(
        &self,
        namespace: &str,
        limit: u64,
        duration: TimeDuration,
        now: OffsetDateTime,
    ) -> RateLimitDecision {
        let mut counters = self
            .counters
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        // Old rule revisions have distinct keys. Sweep their expired windows along with idle keys.
        if counters
            .last_pruned
            .is_none_or(|last| now - last >= TimeDuration::minutes(1))
        {
            counters.windows.retain(|_, window| window.deadline > now);
            counters.last_pruned = Some(now);
        }
        let new_window = || Window {
            deadline: now.saturating_add(duration),
            count: 0,
        };
        let window = counters
            .windows
            .entry(namespace.to_owned())
            .or_insert_with(new_window);
        if now >= window.deadline {
            *window = new_window();
        }
        if window.count < limit {
            window.count = window.count.saturating_add(1);
            RateLimitDecision::allowed()
        } else {
            RateLimitDecision::denied(retry_after_from_duration(window.deadline - now))
        }
    }
}

/// A fixed-window limiter shared by application instances using the same Redis namespace.
#[derive(Debug)]
pub struct RedisRateLimiter {
    limit: u64,
    window: TimeDuration,
    connection: Option<laravel::redis::Connection>,
}

// Use Redis time for both the bucket and Retry-After. The key names the
// rule revision, and every decision on that key runs atomically in Redis.
const CHECK_WINDOW: &str = r"
local now = tonumber(redis.call('TIME')[1])
local duration = tonumber(ARGV[2])
local elapsed = now % duration
local start = now - elapsed
local wait = duration - elapsed
local bucket = redis.call('HMGET', KEYS[1], 'start', 'count')
local count = 0
if tonumber(bucket[1]) == start then
    count = tonumber(bucket[2])
end
if count >= tonumber(ARGV[1]) then
    return {0, wait}
end
redis.call('HSET', KEYS[1], 'start', start, 'count', count + 1)
redis.call('EXPIRE', KEYS[1], wait)
return {1, wait}
";

impl RedisRateLimiter {
    /// Creates a Redis-backed limiter. A missing connection fails closed.
    #[must_use]
    pub fn new(
        limit: u64,
        window: TimeDuration,
        connection: Option<laravel::redis::Connection>,
    ) -> Self {
        Self {
            limit,
            window,
            connection,
        }
    }

    /// Atomically admits or rejects one request in the shared window.
    ///
    /// # Errors
    /// Returns `service_unavailable` if Redis cannot evaluate the counter.
    pub async fn check(
        &self,
        namespace: &str,
        _now: OffsetDateTime,
    ) -> Result<RateLimitDecision, ApiError> {
        self.check_quota(namespace, self.limit, self.window).await
    }

    async fn check_quota(
        &self,
        namespace: &str,
        limit: u64,
        duration: TimeDuration,
    ) -> Result<RateLimitDecision, ApiError> {
        let Some(connection) = &self.connection else {
            return Err(ApiError::new(BusinessCode::ServiceUnavailable));
        };
        let window_seconds = duration.whole_seconds().max(1);
        let key = format!("rate_limit:v2:{namespace}");
        let (allowed, wait): (i64, u64) = connection
            .eval(CHECK_WINDOW)
            .key(&key)
            .arg(limit)
            .arg(window_seconds)
            .await
            .map_err(|_| ApiError::new(BusinessCode::ServiceUnavailable))?;
        if allowed == 1 {
            Ok(RateLimitDecision::allowed())
        } else {
            Ok(RateLimitDecision::denied(wait))
        }
    }
}

/// The rate limiter wired into the application state.
#[derive(Debug)]
pub enum RateLimiter {
    /// In-process bucket for tests and single-instance local runs.
    Memory(MemoryRateLimiter),
    /// Cross-instance bucket backed by Redis.
    Redis(RedisRateLimiter),
}

impl RateLimiter {
    /// A memory-backed limiter.
    #[must_use]
    pub fn memory(limit: u64, window: TimeDuration) -> Self {
        Self::Memory(MemoryRateLimiter::new(limit, window))
    }

    /// A Redis-backed limiter.
    #[must_use]
    pub fn redis(
        limit: u64,
        window: TimeDuration,
        connection: Option<laravel::redis::Connection>,
    ) -> Self {
        Self::Redis(RedisRateLimiter::new(limit, window, connection))
    }

    /// Checks and records one request in a bucket with the default quota.
    ///
    /// # Errors
    /// Returns `service_unavailable` for an unreachable Redis backend.
    pub async fn check(
        &self,
        namespace: &str,
        now: OffsetDateTime,
    ) -> Result<RateLimitDecision, ApiError> {
        match self {
            Self::Memory(limiter) => Ok(limiter.check(namespace, now)),
            Self::Redis(limiter) => limiter.check(namespace, now).await,
        }
    }

    pub(crate) async fn check_quota(
        &self,
        namespace: &str,
        limit: u64,
        duration: TimeDuration,
        now: OffsetDateTime,
    ) -> Result<RateLimitDecision, ApiError> {
        match self {
            Self::Memory(limiter) => Ok(limiter.check_quota(namespace, limit, duration, now)),
            Self::Redis(limiter) => limiter.check_quota(namespace, limit, duration).await,
        }
    }
}

fn retry_after_from_duration(remaining: TimeDuration) -> u64 {
    u64::try_from(remaining.whole_seconds())
        .unwrap_or(0)
        .saturating_add(u64::from(remaining.subsec_nanoseconds() > 0))
        .max(1)
}

#[cfg(test)]
mod tests {
    use time::macros::datetime;

    use super::*;

    #[test]
    fn test_should_reset_only_the_expired_endpoint_window() {
        let limiter = MemoryRateLimiter::new(1, TimeDuration::seconds(4));
        let start = datetime!(2030-01-01 00:00:01 UTC);
        assert!(limiter.check("shared:ListUsers:r1", start).allowed);
        let blocked = limiter.check("shared:ListUsers:r1", start);
        assert_eq!(blocked.retry_after_seconds, Some(4));
        assert!(
            limiter
                .check("shared:ListRoles:r1", start + TimeDuration::seconds(2))
                .allowed
        );
        assert!(limiter.check("shared:ListUsers:r2", start).allowed);
        assert!(
            limiter
                .check("shared:ListUsers:r1", start + TimeDuration::seconds(4))
                .allowed
        );
        assert!(
            !limiter
                .check("shared:ListRoles:r1", start + TimeDuration::seconds(4))
                .allowed
        );
    }

    #[tokio::test]
    async fn test_should_fail_closed_when_redis_is_unavailable() {
        let limiter = RateLimiter::redis(10, TimeDuration::seconds(60), None);
        let result = limiter
            .check("wearbase.admin.v1", datetime!(2030-01-01 00:00:00 UTC))
            .await;
        assert_eq!(
            result.err().map(|error| error.code()),
            Some(BusinessCode::ServiceUnavailable)
        );
    }
}

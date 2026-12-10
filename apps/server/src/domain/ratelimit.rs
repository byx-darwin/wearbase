//! Single-app request rate limiting.
//!
//! v0.1 uses one shared bucket for the whole admin surface, counted across
//! users and instances. The [`MemoryRateLimiter`] is the deterministic test
//! backend; the [`RedisRateLimiter`] atomically increments a Redis key with a
//! TTL so two processes sharing the same Redis observe one quota. A Redis
//! limiter with no reachable connection fails closed (`503`) instead of
//! silently allowing requests past an unshared bucket.

use std::{
    collections::HashMap,
    sync::{
        Mutex,
        atomic::{AtomicU64, Ordering},
    },
};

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

/// A fixed-window limiter keyed by namespace, held in process memory.
#[derive(Debug)]
pub struct MemoryRateLimiter {
    limit: u64,
    window: TimeDuration,
    windows: Mutex<HashMap<String, Window>>,
}

#[derive(Debug)]
struct Window {
    started: OffsetDateTime,
    count: AtomicU64,
}

impl MemoryRateLimiter {
    /// Creates a limiter allowing `limit` requests per `window`.
    #[must_use]
    pub fn new(limit: u64, window: TimeDuration) -> Self {
        Self {
            limit,
            window,
            windows: Mutex::new(HashMap::new()),
        }
    }

    /// Checks and records one request in `namespace` at instant `now`.
    #[must_use]
    pub fn check(&self, namespace: &str, now: OffsetDateTime) -> RateLimitDecision {
        let mut windows = self
            .windows
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let window = windows
            .entry(namespace.to_owned())
            .or_insert_with(|| Window {
                started: now,
                count: AtomicU64::new(0),
            });

        // Reset when the fixed window has elapsed.
        if now - window.started >= self.window {
            window.started = now;
            window.count.store(0, Ordering::Relaxed);
        }

        let count = window
            .count
            .fetch_add(1, Ordering::SeqCst)
            .saturating_add(1);
        if count <= self.limit {
            return RateLimitDecision {
                allowed: true,
                retry_after_seconds: None,
            };
        }

        // The in-memory window starts at the first request, not at a Unix-aligned
        // boundary, so the retry hint must count down from that same deadline.
        let deadline = window.started + self.window;
        RateLimitDecision {
            allowed: false,
            retry_after_seconds: Some(retry_after_until(deadline, now)),
        }
    }
}

/// A fixed-window limiter whose bucket is stored in Redis, shared across every
/// process that uses the same connection and key namespace.
#[derive(Debug)]
pub struct RedisRateLimiter {
    limit: u64,
    window: TimeDuration,
    connection: Option<laravel::redis::Connection>,
}

impl RedisRateLimiter {
    /// Creates a Redis-backed limiter. A `None` connection fails closed.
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

    /// Atomically increments the window key and, on its first use, sets the
    /// window TTL. The Lua script runs as one atomic operation so two instances
    /// never double-count or reset each other's window.
    ///
    /// # Errors
    ///
    /// Returns `service_unavailable` when the Redis connection is missing or the
    /// command fails, so a degraded shared bucket fails closed.
    pub async fn check(
        &self,
        namespace: &str,
        now: OffsetDateTime,
    ) -> Result<RateLimitDecision, ApiError> {
        let Some(connection) = &self.connection else {
            return Err(ApiError::new(BusinessCode::ServiceUnavailable));
        };
        let window_seconds = window_seconds(self.window);
        let key = window_key(namespace, now, window_seconds);

        let current: i64 = connection
            .eval(
                "local c = redis.call('INCR', KEYS[1]); if c == 1 then redis.call('EXPIRE', \
                 KEYS[1], ARGV[1]) end; return c",
            )
            .key(&key)
            .arg(window_seconds)
            .await
            .map_err(|_| ApiError::new(BusinessCode::ServiceUnavailable))?;

        let count = u64::try_from(current).unwrap_or(u64::MAX);
        if count <= self.limit {
            Ok(RateLimitDecision {
                allowed: true,
                retry_after_seconds: None,
            })
        } else {
            Ok(RateLimitDecision {
                allowed: false,
                retry_after_seconds: Some(retry_after_aligned(now, self.window)),
            })
        }
    }
}

/// The rate limiter wired into the application state.
#[derive(Debug)]
pub enum RateLimiter {
    /// In-process bucket (tests and single-instance local runs).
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

    /// A Redis-backed limiter. A `None` connection fails closed.
    #[must_use]
    pub fn redis(
        limit: u64,
        window: TimeDuration,
        connection: Option<laravel::redis::Connection>,
    ) -> Self {
        Self::Redis(RedisRateLimiter::new(limit, window, connection))
    }

    /// Checks and records one request in `namespace`.
    ///
    /// # Errors
    ///
    /// The Redis backend returns `service_unavailable` when the shared bucket is
    /// unreachable, so the caller maps a degraded limiter to `503`.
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
}

/// The Redis key for a fixed window, stable across instances sharing a clock.
fn window_key(namespace: &str, now: OffsetDateTime, window_seconds: u64) -> String {
    let epoch = u64::try_from(now.unix_timestamp()).unwrap_or(0);
    let bucket = epoch / window_seconds.max(1);
    format!("rate_limit:{namespace}:{bucket}")
}

/// The fixed-window length in whole seconds, at least one.
fn window_seconds(window: TimeDuration) -> u64 {
    u64::try_from(window.whole_seconds())
        .unwrap_or(u64::MAX)
        .max(1)
}

/// Whole seconds until the current Unix-aligned fixed window elapses, at least
/// one. The Redis backend derives its key from an aligned epoch bucket, so this
/// hint and the key stay consistent across instances sharing a clock.
fn retry_after_aligned(now: OffsetDateTime, window: TimeDuration) -> u64 {
    let elapsed = TimeDuration::seconds(
        now.unix_timestamp()
            .rem_euclid(window.whole_seconds().max(1)),
    );
    let remaining = window - elapsed;
    retry_after_from_duration(remaining)
}

/// Whole seconds until `deadline`, at least one, for a window whose start is
/// tracked directly (the in-memory backend) rather than Unix-aligned.
fn retry_after_until(deadline: OffsetDateTime, now: OffsetDateTime) -> u64 {
    if deadline <= now {
        return 1;
    }
    retry_after_from_duration(deadline - now)
}

/// Ceils a positive duration to whole seconds, at least one.
fn retry_after_from_duration(remaining: TimeDuration) -> u64 {
    u64::try_from(remaining.whole_seconds())
        .unwrap_or(u64::MAX)
        .saturating_add(u64::from(remaining.subsec_nanoseconds() > 0))
        .max(1)
}

#[cfg(test)]
mod tests {
    // Test code may surface assertion failures directly.
    #![allow(clippy::expect_used, clippy::unwrap_used, reason = "test assertions")]

    use time::macros::datetime;

    use super::*;

    #[test]
    fn test_should_derive_stable_window_keys() {
        let now = datetime!(2030-01-01 00:00:00 UTC);
        assert_eq!(
            window_key("wearbase.admin.v1", now, 60),
            "rate_limit:wearbase.admin.v1:31557600"
        );
        // A different window moves the bucket boundary.
        assert_eq!(
            window_key("wearbase.admin.v1", now, 30),
            "rate_limit:wearbase.admin.v1:63115200"
        );
    }

    #[test]
    fn test_should_compute_positive_aligned_retry_after() {
        let now = datetime!(2030-01-01 00:00:30 UTC);
        let retry = retry_after_aligned(now, TimeDuration::seconds(60));
        assert!(retry >= 1);
    }

    #[test]
    fn test_should_count_memory_retry_after_from_window_deadline() {
        // The window starts at the first request, one second past a Unix-aligned
        // boundary. The retry hint must target that start + 4s, not the aligned
        // boundary (which would under-report by one second and still deny).
        let limiter = MemoryRateLimiter::new(1, TimeDuration::seconds(4));
        let start = datetime!(2030-01-01 00:00:01 UTC);

        let first = limiter.check("ns", start);
        assert!(first.allowed);

        let denied = limiter.check("ns", start);
        assert!(!denied.allowed);
        assert_eq!(denied.retry_after_seconds, Some(4));

        // Three seconds later the same window is still open.
        let still_denied = limiter.check("ns", start + TimeDuration::seconds(3));
        assert!(!still_denied.allowed);

        // Four seconds after the first request the window resets.
        let recovered = limiter.check("ns", start + TimeDuration::seconds(4));
        assert!(recovered.allowed);
    }

    #[tokio::test]
    async fn test_should_fail_closed_when_redis_is_unavailable() {
        let limiter = RateLimiter::redis(10, TimeDuration::seconds(60), None);
        let decision = limiter
            .check("wearbase.admin.v1", datetime!(2030-01-01 00:00:00 UTC))
            .await;
        assert_eq!(
            decision.err().map(|error| error.code()),
            Some(BusinessCode::ServiceUnavailable)
        );
    }

    #[test]
    fn test_should_isolate_redis_windows_by_namespace() {
        let now = datetime!(2030-01-01 00:00:00 UTC);
        let production = "wearbase.admin.v1:production";
        let staging = "wearbase.admin.v1:staging";

        // Same environment + same window → identical Redis key, so two instances
        // of one environment share a single bucket.
        assert_eq!(
            window_key(production, now, 60),
            window_key(production, now, 60)
        );
        // Different environments → different keys, so they count independently
        // even when they share the same Redis logical database.
        assert_ne!(
            window_key(production, now, 60),
            window_key(staging, now, 60)
        );
    }
}

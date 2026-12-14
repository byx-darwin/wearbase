//! Fixed-window request counters for in-process testing and shared Redis.

use std::{collections::HashMap, num::NonZeroU64, sync::Mutex};

use time::{Duration as TimeDuration, OffsetDateTime};
use wearbase_server_support::rate_limit::{
    Bucket as CounterBucket, CounterStore, Decision, LimitExceeded, Quotas, StoreUnavailable,
};

use crate::domain::{ApiError, BusinessCode};

/// The outcome of a rate-limit check.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RateLimitDecision {
    /// Whether the request is allowed.
    pub allowed: bool,
    /// Whole seconds until the window resets, when the request is denied.
    pub retry_after_seconds: Option<u64>,
}

#[derive(Debug, Clone, Copy)]
struct Bucket<'a> {
    namespace: &'a str,
    max_requests: u64,
    window: TimeDuration,
}

impl<'a> TryFrom<CounterBucket<'a>> for Bucket<'a> {
    type Error = StoreUnavailable;

    fn try_from(bucket: CounterBucket<'a>) -> Result<Self, Self::Error> {
        let quota = bucket.quota();
        let seconds = i64::try_from(quota.window_seconds().get()).map_err(|_| StoreUnavailable)?;
        Ok(Self {
            namespace: bucket.key(),
            max_requests: quota.capacity(),
            window: TimeDuration::seconds(seconds),
        })
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum RateLimitScope {
    Endpoint,
    Personal,
    Both,
}

impl RateLimitScope {
    pub(crate) fn wire(self) -> &'static str {
        match self {
            Self::Endpoint => "ENDPOINT",
            Self::Personal => "PERSONAL",
            Self::Both => "BOTH",
        }
    }
}

#[derive(Debug, Clone, Copy)]
struct WindowWaits(u64, u64);

impl WindowWaits {
    fn single_decision(self) -> RateLimitDecision {
        RateLimitDecision {
            allowed: self.0 == 0,
            retry_after_seconds: (self.0 > 0).then_some(self.0),
        }
    }

    fn decision(self) -> Decision {
        match (NonZeroU64::new(self.0), NonZeroU64::new(self.1)) {
            (None, None) => Decision::Allowed,
            (Some(wait), None) => Decision::Limited(LimitExceeded::Endpoint(wait)),
            (None, Some(wait)) => Decision::Limited(LimitExceeded::Personal(wait)),
            (Some(endpoint), Some(personal)) => {
                Decision::Limited(LimitExceeded::Both { endpoint, personal })
            }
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
        self.check_buckets(
            Bucket {
                namespace,
                max_requests: self.limit,
                window: self.window,
            },
            None,
            now,
        )
        .single_decision()
    }

    fn check_buckets(
        &self,
        endpoint: Bucket<'_>,
        personal: Option<Bucket<'_>>,
        now: OffsetDateTime,
    ) -> WindowWaits {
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

        let wait = |bucket: Bucket<'_>| {
            let active = counters
                .windows
                .get(bucket.namespace)
                .filter(|window| window.deadline > now);
            let (count, deadline) = active
                .map_or((0, now.saturating_add(bucket.window)), |window| {
                    (window.count, window.deadline)
                });
            if count >= bucket.max_requests {
                retry_after_from_duration(deadline - now)
            } else {
                0
            }
        };
        let waits = WindowWaits(wait(endpoint), personal.map_or(0, wait));
        if waits.0 == 0 && waits.1 == 0 {
            for bucket in [Some(endpoint), personal].into_iter().flatten() {
                let new_window = || Window {
                    deadline: now.saturating_add(bucket.window),
                    count: 0,
                };
                let window = counters
                    .windows
                    .entry(bucket.namespace.to_owned())
                    .or_insert_with(new_window);
                if now >= window.deadline {
                    *window = new_window();
                }
                window.count = window.count.saturating_add(1);
            }
        }
        waits
    }
}

/// A fixed-window limiter shared by application instances using the same Redis namespace.
#[derive(Debug)]
pub struct RedisRateLimiter {
    limit: u64,
    window: TimeDuration,
    connection: Option<laravel::redis::Connection>,
}

// Read all windows before debiting any. Keys retain their v0.2 endpoint
// format, while the optional second key belongs to the verified user.
const CHECK_WINDOWS: &str = r"
local now = tonumber(redis.call('TIME')[1])
local rejected = {0, 0}
local starts = {}
local waits = {}
local counts = {}
for i, key in ipairs(KEYS) do
    local limit = tonumber(ARGV[i * 2 - 1])
    local duration = tonumber(ARGV[i * 2])
    local elapsed = now % duration
    starts[i] = now - elapsed
    waits[i] = duration - elapsed
    local bucket = redis.call('HMGET', key, 'start', 'count')
    counts[i] = 0
    if tonumber(bucket[1]) == starts[i] then
        counts[i] = tonumber(bucket[2])
    end
    if counts[i] >= limit then
        rejected[i] = waits[i]
    end
end
if rejected[1] == 0 and rejected[2] == 0 then
    for i, key in ipairs(KEYS) do
        redis.call('HSET', key, 'start', starts[i], 'count', counts[i] + 1)
        redis.call('EXPIRE', key, waits[i])
    end
end
return rejected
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
        Ok(self
            .check_buckets(
                Bucket {
                    namespace,
                    max_requests: self.limit,
                    window: self.window,
                },
                None,
            )
            .await?
            .single_decision())
    }

    async fn check_buckets(
        &self,
        endpoint: Bucket<'_>,
        personal: Option<Bucket<'_>>,
    ) -> Result<WindowWaits, ApiError> {
        let Some(connection) = &self.connection else {
            return Err(ApiError::new(BusinessCode::ServiceUnavailable));
        };
        let mut script = connection.eval(CHECK_WINDOWS);
        for bucket in [Some(endpoint), personal].into_iter().flatten() {
            script = script
                .key(format!("rate_limit:v2:{}", bucket.namespace))
                .arg(bucket.max_requests)
                .arg(bucket.window.whole_seconds().max(1));
        }
        let (endpoint, personal): (u64, u64) = script
            .await
            .map_err(|_| ApiError::new(BusinessCode::ServiceUnavailable))?;
        Ok(WindowWaits(endpoint, personal))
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

    pub(crate) async fn check_buckets(
        &self,
        endpoint: CounterBucket<'_>,
        personal: Option<CounterBucket<'_>>,
        now: OffsetDateTime,
    ) -> Result<(), ApiError> {
        let quotas = Quotas::new(endpoint, personal)
            .map_err(|_| ApiError::new(BusinessCode::ServiceUnavailable))?;
        let decision = WearBaseCounter { limiter: self, now }
            .check_and_consume(quotas)
            .await
            .map_err(|_| ApiError::new(BusinessCode::ServiceUnavailable))?;
        let Decision::Limited(limited) = decision else {
            return Ok(());
        };
        let scope = match limited {
            LimitExceeded::Endpoint(_) => RateLimitScope::Endpoint,
            LimitExceeded::Personal(_) => RateLimitScope::Personal,
            LimitExceeded::Both { .. } => RateLimitScope::Both,
        };
        Err(ApiError::scoped_rate_limited(
            limited.retry_after().get(),
            scope,
        ))
    }
}

/// Binds the call's clock to the process-local store. Redis uses its own shared clock.
#[derive(Debug)]
struct WearBaseCounter<'a> {
    limiter: &'a RateLimiter,
    now: OffsetDateTime,
}

impl CounterStore for WearBaseCounter<'_> {
    async fn check_and_consume(&self, quotas: Quotas<'_>) -> Result<Decision, StoreUnavailable> {
        let endpoint = Bucket::try_from(quotas.endpoint())?;
        let personal = quotas.personal().map(Bucket::try_from).transpose()?;
        let waits = match self.limiter {
            RateLimiter::Memory(limiter) => limiter.check_buckets(endpoint, personal, self.now),
            RateLimiter::Redis(limiter) => limiter
                .check_buckets(endpoint, personal)
                .await
                .map_err(|_| StoreUnavailable)?,
        };
        Ok(waits.decision())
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
    use wearbase_server_support::rate_limit::Quota;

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

    #[test]
    fn test_should_preserve_the_available_bucket_when_the_other_is_exhausted() {
        let limiter = MemoryRateLimiter::new(1, TimeDuration::seconds(4));
        let start = datetime!(2030-01-01 00:00:01 UTC);
        let endpoint = Bucket {
            namespace: "endpoint:users",
            max_requests: 1,
            window: TimeDuration::seconds(4),
        };
        let other = Bucket {
            namespace: "endpoint:roles",
            ..endpoint
        };
        let personal = Bucket {
            namespace: "user:A",
            max_requests: 1,
            window: TimeDuration::seconds(9),
        };
        let second_user = Bucket {
            namespace: "user:B",
            ..personal
        };
        assert_eq!(
            limiter
                .check_buckets(endpoint, Some(personal), start)
                .decision(),
            Decision::Allowed
        );
        let denied = limiter.check_buckets(endpoint, Some(personal), start);
        assert_eq!((denied.0, denied.1), (4, 9));
        let denied = limiter.check_buckets(endpoint, Some(second_user), start);
        assert_eq!((denied.0, denied.1), (4, 0));
        assert_eq!(
            limiter
                .check_buckets(other, Some(second_user), start)
                .decision(),
            Decision::Allowed
        );
        let denied =
            limiter.check_buckets(endpoint, Some(personal), start + TimeDuration::seconds(4));
        assert_eq!((denied.0, denied.1), (0, 5));
        assert_eq!(
            limiter
                .check_buckets(endpoint, None, start + TimeDuration::seconds(4))
                .decision(),
            Decision::Allowed
        );
    }

    #[tokio::test]
    async fn test_should_reject_shared_bucket_keys_before_debiting() {
        let limiter = RateLimiter::memory(1, TimeDuration::seconds(4));
        let start = datetime!(2030-01-01 00:00:01 UTC);
        let bucket = CounterBucket::new("shared", Quota::new(1, NonZeroU64::MIN));

        let rejected = limiter.check_buckets(bucket, Some(bucket), start).await;
        assert_eq!(
            rejected.err().map(|error| error.code()),
            Some(BusinessCode::ServiceUnavailable)
        );
        assert!(matches!(limiter.check("shared", start).await, Ok(result) if result.allowed));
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

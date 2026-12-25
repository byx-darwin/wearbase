//! Fixed, read-only dependency probes. Never forward a server reply or a driver error.

use std::collections::BTreeMap;

use anyhow::{Result, anyhow, ensure};
use laravel::{Application, db, redis::RedisManager};
use secrecy::{ExposeSecret as _, SecretString};
use tokio::time::{Instant, timeout_at};

/// A separate ACL identity on the application's Redis instance, never a new endpoint.
#[derive(Clone, Debug)]
pub(crate) struct RedisProbe(SecretString);

impl RedisProbe {
    pub(crate) fn configured(env: &laravel::config::Env, enabled: bool) -> Result<Option<Self>> {
        let probe = Self::from_env(env)?;
        ensure!(
            enabled || probe.is_none(),
            "Redis probe credentials require dependency metrics"
        );
        Ok(probe)
    }

    fn from_env(env: &laravel::config::Env) -> Result<Option<Self>> {
        let user = env.get::<String>("WEARBASE_REDIS_PROBE_USER");
        let password = env.get::<String>("WEARBASE_REDIS_PROBE_PASSWORD");
        let (user, password) = match (user, password) {
            (None, None) => return Ok(None),
            (Some(u), Some(p)) => (u, SecretString::from(p)),
            _ => anyhow::bail!("Redis probe credentials must be configured together"),
        };
        let invalid = || anyhow!("invalid Redis probe configuration");
        let mut url = env
            .get::<String>("REDIS_URL")
            .and_then(|s| reqwest::Url::parse(&s).ok())
            .ok_or_else(invalid)?;
        ensure!(
            matches!(url.scheme(), "redis" | "rediss")
                && url.host().is_some()
                && url.query().is_none()
                && url.fragment().is_none()
                && user != url.username()
                && user != "default"
                && (1..=64).contains(&user.len())
                && user
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"_-".contains(&b))
                && (32..=256).contains(&password.expose_secret().len())
                && password
                    .expose_secret()
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"_-".contains(&b)),
            "invalid Redis probe configuration"
        );
        url.set_username(&user).map_err(|()| invalid())?;
        url.set_password(Some(password.expose_secret()))
            .map_err(|()| invalid())?;
        url.set_path("/0");
        Ok(Some(Self(SecretString::from(url.to_string()))))
    }
}

type Values = BTreeMap<&'static str, f64>;

pub(super) async fn sample(app: &Application, dependency: &str) -> Result<Values> {
    let deadline = Instant::now() + std::time::Duration::from_secs(3);
    match dependency {
        "postgres" => timeout_at(deadline, postgres()).await?,
        "redis" => redis(app, deadline).await,
        _ => Err(anyhow!("unsupported dependency")),
    }
}

async fn postgres() -> Result<Values> {
    let row = db::query!(
        "SELECT numbackends::float8 AS connections, xact_commit::float8 AS commits,
                xact_rollback::float8 AS rollbacks, deadlocks::float8 AS deadlocks,
                blks_hit::float8 AS cache_hits, blks_read::float8 AS disk_reads
         FROM pg_stat_database WHERE datname = current_database()"
    )
    .use_write_connection()
    .select_one()
    .await
    .map_err(|_| anyhow!("postgres probe failed"))?
    .ok_or_else(|| anyhow!("postgres statistics unavailable"))?;
    let mut values = Values::new();
    for name in [
        "connections",
        "commits",
        "rollbacks",
        "deadlocks",
        "cache_hits",
        "disk_reads",
    ] {
        let value: f64 = row
            .try_get(name)
            .map_err(|_| anyhow!("invalid postgres statistics"))?;
        values.insert(name, value);
    }
    Ok(values)
}

async fn redis(app: &Application, deadline: Instant) -> Result<Values> {
    // Keep probe traffic separate from session state and quota counters.
    let manager = RedisManager::new(&app.config().redis);
    let connection = if let Some(probe) = app.config().get::<RedisProbe>() {
        manager.add_connection(
            "monitor",
            laravel::config::redis::ConnectionConfig::new(probe.0.expose_secret()),
        );
        manager.connection("monitor")
    } else {
        manager.default_connection()
    }
    .map_err(|_| anyhow!("redis configuration unavailable"))?;
    let pong = timeout_at(deadline, connection.command::<String>("PING"))
        .await?
        .map_err(|_| anyhow!("redis probe failed"))?;
    ensure!(pong == "PONG", "invalid redis probe reply");
    // INFO may be denied by the server ACL. A successful PING still proves reachability.
    Ok(optional_info(deadline, connection.command::<String>("INFO")).await)
}

async fn optional_info<E>(
    deadline: Instant,
    info: impl std::future::IntoFuture<Output = Result<String, E>>,
) -> Values {
    match timeout_at(deadline, info).await {
        Ok(Ok(raw)) => redis_info(&raw),
        Ok(Err(_)) | Err(_) => Values::new(),
    }
}

fn redis_info(info: &str) -> Values {
    info.lines()
        .filter_map(|line| {
            let (key, raw) = line.split_once(':')?;
            let name = match key {
                "connected_clients" => "connections",
                "used_memory" => "memory_bytes",
                "total_commands_processed" => "commands",
                "keyspace_hits" => "hits",
                "keyspace_misses" => "misses",
                "evicted_keys" => "evictions",
                _ => return None,
            };
            if raw.len() > 20 || !raw.bytes().all(|byte| byte.is_ascii_digit()) {
                return None;
            }
            Some((name, raw.parse::<f64>().ok()?))
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeMap;

    use super::redis_info;

    #[test]
    fn dedicated_probe_keeps_endpoint_and_never_selects_a_business_database() -> anyhow::Result<()>
    {
        use laravel::config::Env;
        use secrecy::ExposeSecret as _;
        let base = "rediss://cache.example.test:6380/4";
        let mut bytes = [0; 32];
        getrandom::getrandom(&mut bytes).map_err(|_| anyhow::anyhow!("random"))?;
        let key = hex::encode(bytes);
        let env = Env::from_iter([
            ("REDIS_URL", base),
            ("WEARBASE_REDIS_PROBE_USER", "observer"),
            ("WEARBASE_REDIS_PROBE_PASSWORD", key.as_str()),
        ]);
        let probe =
            super::RedisProbe::from_env(&env)?.ok_or_else(|| anyhow::anyhow!("missing probe"))?;
        let url = reqwest::Url::parse(probe.0.expose_secret())?;
        assert_eq!(url.host_str(), Some("cache.example.test"));
        assert_eq!(url.scheme(), "rediss");
        assert_eq!(url.port(), Some(6380));
        assert_eq!(url.path(), "/0");
        assert_eq!(url.username(), "observer");
        assert!(url.password().is_some_and(|p| p == key));
        assert!(super::RedisProbe::configured(&env, false).is_err());
        assert!(!format!("{probe:?}").contains(&key));
        for partial in [
            ("WEARBASE_REDIS_PROBE_USER", "observer"),
            ("WEARBASE_REDIS_PROBE_PASSWORD", key.as_str()),
        ] {
            assert!(
                super::RedisProbe::from_env(&Env::from_iter([("REDIS_URL", base), partial]))
                    .is_err()
            );
        }
        assert!(super::RedisProbe::from_env(&Env::from_iter([("REDIS_URL", base)]))?.is_none());
        Ok(())
    }

    #[tokio::test]
    async fn slow_info_preserves_successful_ping() {
        let deadline = tokio::time::Instant::now() + std::time::Duration::from_millis(5);
        let pending = std::future::pending::<Result<String, ()>>();
        let values = super::optional_info(deadline, pending).await;
        assert!(values.is_empty());
    }

    #[test]
    fn reads_only_the_six_allowed_redis_counters() {
        let values = redis_info(concat!(
            "# Clients\r\nconnected_clients:3\r\n",
            "# Memory\r\nused_memory:4100\r\nused_memory_peak:8500\r\n",
            "# Stats\r\ntotal_commands_processed:301\r\n",
            "keyspace_hits:45\r\nkeyspace_misses:0\r\nevicted_keys:1\r\n",
            "tcp_port:9999\r\ndb0:keys=20,expires=10,avg_ttl=23\r\n",
        ));
        assert_eq!(
            values,
            BTreeMap::from([
                ("connections", 3.0),
                ("memory_bytes", 4100.0),
                ("commands", 301.0),
                ("hits", 45.0),
                ("misses", 0.0),
                ("evictions", 1.0),
            ])
        );
    }

    #[test]
    fn omitted_or_invalid_counters_are_not_converted_to_zero() {
        assert!(redis_info("").is_empty());
        assert_eq!(
            redis_info(concat!(
                "keyspace_hits:NaN\nkeyspace_misses:-1\nevicted_keys:1.5\n",
                "used_memory:1e8\nconnected_clients:42\ntotal_commands_processed:inf\n",
            )),
            BTreeMap::from([("connections", 42.0)])
        );
    }
}

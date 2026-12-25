//! Fixed Traceway project and separate machine credentials for OTLP and readback.

mod dependencies;
mod export;
mod probe;
mod query;
pub(crate) mod signals;

use std::{sync::Arc, time::Duration};

use anyhow::{Context, Result, ensure};
pub(crate) use export::Recorder;
use laravel::config::Env;
pub(crate) use probe::RedisProbe;
pub(crate) use query::{Query, Reader, admin::admin_query};
use reqwest::Url;
use secrecy::SecretString;

const COUNT: &str = "http.server.request.count";
const LATENCY: &str = "http.server.request.duration";
const RPC: &str = "wearbase.rpc";
const SCOPE: &str = "wearbase.scope";
const TIMEOUT: Duration = Duration::from_secs(5);

#[derive(Default)]
pub(crate) struct Traceway {
    pub(crate) recorder: Recorder,
    pub(crate) reader: Option<Arc<Reader>>,
}

// Both HTTP stacks use the validated addresses directly, without a second lookup.
#[derive(Debug)]
struct MetricsDns {
    staging_loopback: bool,
}

impl reqwest::dns::Resolve for MetricsDns {
    fn resolve(&self, name: reqwest::dns::Name) -> reqwest::dns::Resolving {
        let local = self.staging_loopback;
        Box::pin(async move {
            let addresses = if local {
                vec![std::net::SocketAddr::from(([127, 0, 0, 1], 0))]
            } else {
                super::http_client::resolve_public_addresses(name.as_str(), 0).await?
            };
            Ok(Box::new(addresses.into_iter()) as reqwest::dns::Addrs)
        })
    }
}

struct Target {
    dns: Arc<MetricsDns>,
    base: Url,
    service: String,
    environment: String,
}

impl Traceway {
    pub(crate) fn from_env(env: &Env) -> Result<Self> {
        let traces = env.get::<bool>("WEARBASE_TRACEWAY_TRACES").unwrap_or(false);
        let logs = env.get::<bool>("WEARBASE_TRACEWAY_LOGS").unwrap_or(false);
        let read = env.get::<String>("WEARBASE_TRACEWAY_READ_TOKEN");
        let write = env.get::<String>("WEARBASE_TRACEWAY_WRITE_TOKEN");
        ensure!(
            !(traces || logs) || write.is_some(),
            "Traceway tracing and logging require write credentials"
        );
        let project = env.get::<String>("WEARBASE_TRACEWAY_PROJECT_ID");
        let url = env.get::<String>("WEARBASE_TRACEWAY_URL");
        if read.is_none() && write.is_none() && project.is_none() && url.is_none() {
            return Ok(Self::default());
        }
        let base = Url::parse(&url.context("missing WEARBASE_TRACEWAY_URL")?)
            .map_err(|_| anyhow::anyhow!("invalid WEARBASE_TRACEWAY_URL"))?;
        let environment = env
            .get::<String>("APP_ENV")
            .unwrap_or_else(|| "production".into());
        let local = environment == "testing"
            && base.scheme() == "http"
            && matches!(base.host_str(), Some("127.0.0.1" | "[::1]"));
        ensure!(
            ((base.scheme() == "https" && base.domain().is_some()) || local)
                && base.username().is_empty()
                && base.password().is_none()
                && base.query().is_none()
                && base.fragment().is_none()
                && base.path() == "/",
            "WEARBASE_TRACEWAY_URL requires an HTTPS origin"
        );
        ensure!(
            read.is_some() || write.is_some(),
            "missing Traceway credentials"
        );
        ensure!(
            read != write,
            "use separate Traceway read and write credentials"
        );
        for token in [read.as_ref(), write.as_ref()].into_iter().flatten() {
            ensure!(
                !token.is_empty() && token.bytes().all(|v| v.is_ascii_graphic()),
                "invalid Traceway credentials"
            );
        }
        let staging_loopback = env
            .get::<bool>("WEARBASE_TRACEWAY_STAGING_LOOPBACK")
            .unwrap_or(false);
        if staging_loopback {
            let public = env
                .get::<String>("PUBLIC_ORIGIN")
                .and_then(|s| Url::parse(&s).ok());
            ensure!(
                environment == "staging"
                    && base.port().is_some_and(|port| port > 1023)
                    && public.is_some_and(|url| url.scheme() == "https" && url.domain() == base.domain()),
                "local Traceway requires a dedicated staging port on the public HTTPS hostname"
            );
        }
        let target = Target {
            dns: Arc::new(MetricsDns { staging_loopback }),
            base,
            environment,
            service: env
                .get::<String>("OTEL_SERVICE_NAME")
                .unwrap_or_else(|| "wearbase-server".into()),
        };
        ensure!(
            !target.service.trim().is_empty() && !target.environment.trim().is_empty(),
            "missing Traceway service or environment"
        );
        let reader = match (read, project) {
            (Some(token), Some(id)) => Some(Arc::new(Reader::new(
                &target,
                &id,
                SecretString::from(token),
                env.get::<bool>("WEARBASE_TRACEWAY_ISOLATED_PROJECT")
                    .unwrap_or(false),
            )?)),
            (None, None) => None,
            _ => anyhow::bail!("Traceway read token and project ID must be set together"),
        };
        let recorder = if let Some(token) = write {
            Recorder::new(&target, &token, traces, logs)?
        } else {
            Recorder::default()
        };
        Ok(Self { recorder, reader })
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Category {
    Admin,
    Miniapp,
    App,
    Device,
    Other,
}

impl Category {
    fn scope(self) -> &'static str {
        if self == Self::Admin {
            "admin"
        } else {
            "business"
        }
    }
    fn name(self) -> &'static str {
        match self {
            Self::Admin => "admin",
            Self::Miniapp => "miniapp",
            Self::App => "app",
            Self::Device => "device",
            Self::Other => "other",
        }
    }
}

// Only called with Laravel route patterns. Never use an incoming URI as a label.
fn endpoint(method: &str, route: &str) -> Option<(String, Category)> {
    let path = route
        .strip_prefix("/api/")
        .or_else(|| route.strip_prefix("/pb/"))?;
    if path.starts_with("admin/v1/ObservabilityService/")
        || path.starts_with("v1/monitor/")
        || matches!(
            path,
            "version" | "v1/agent/notifications" | "v1/agent/stream" | "v1/agent/metrics"
        )
    {
        return None;
    }
    let category = match path.split('/').next()? {
        "admin" => Category::Admin,
        "miniapp" => Category::Miniapp,
        "app" => Category::App,
        "device" => Category::Device,
        _ => Category::Other,
    };
    if let Some(rpc) = path.strip_prefix("admin/v1/") {
        let rpc = if rpc == "session" {
            "AuthService/GetSession"
        } else {
            rpc
        };
        if let Some(endpoint) = crate::modules::quota::domain::Endpoint::parse(rpc) {
            return Some((endpoint.name().to_owned(), Category::Admin));
        }
    }
    let method = match method {
        "HEAD" => "GET",
        "GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "OPTIONS" | "TRACE" | "CONNECT" => method,
        _ => return None,
    };
    Some((format!("{method} /{path}"), category))
}

#[derive(Clone, Default)]
pub(crate) struct Catalog(Arc<std::collections::BTreeMap<String, Category>>);

impl Catalog {
    pub(crate) fn from_app(app: &laravel::Application) -> Self {
        let mut entries = std::collections::BTreeMap::new();
        for route in app.routes().iter() {
            for method in &route.methods {
                if let Some((name, category)) = endpoint(method, &route.uri) {
                    entries.insert(name, category);
                }
            }
        }
        Self(Arc::new(entries))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_unpinned_internal_metrics_targets() {
        for (environment, url, pin) in [
            ("production", "https://127.0.0.1", "false"),
            ("production", "https://[::1]", "false"),
            ("staging", "https://10.0.0.1", "false"),
            ("production", "https://metrics.example.test", "true"),
            ("staging", "https://metrics.example.test", "true"),
        ] {
            let env = Env::from_iter([
                ("APP_ENV", environment),
                ("WEARBASE_TRACEWAY_URL", url),
                ("WEARBASE_TRACEWAY_STAGING_LOOPBACK", pin),
                ("WEARBASE_TRACEWAY_READ_TOKEN", "fixture"),
                ("WEARBASE_TRACEWAY_PROJECT_ID", "fixture"),
            ]);
            assert!(Traceway::from_env(&env).is_err(), "{environment} {url}");
        }
    }

    #[test]
    fn staging_pin_requires_matching_tls_hostname() {
        for (domain, valid) in [
            ("https://admin.example.test", true),
            ("https://other.example.test", false),
        ] {
            let env = Env::from_iter([
                ("APP_ENV", "staging"),
                ("PUBLIC_ORIGIN", domain),
                ("WEARBASE_TRACEWAY_URL", "https://admin.example.test:18280"),
                ("WEARBASE_TRACEWAY_STAGING_LOOPBACK", "true"),
                ("WEARBASE_TRACEWAY_READ_TOKEN", "fixture"),
                ("WEARBASE_TRACEWAY_PROJECT_ID", "fixture"),
            ]);
            assert_eq!(Traceway::from_env(&env).is_ok(), valid);
        }
    }

    #[test]
    fn should_keep_business_templates_and_exclude_internal_routes() {
        for (prefix, category) in [
            ("miniapp", Category::Miniapp),
            ("app", Category::App),
            ("device", Category::Device),
            ("orders", Category::Other),
        ] {
            let route = format!("/{prefix}/v1/items/{{id}}");
            for wire in ["api", "pb"] {
                assert_eq!(
                    endpoint("GET", &format!("/{wire}{route}")),
                    Some((format!("GET {route}"), category))
                );
            }
            assert_eq!(category.scope(), "business");
        }
        for route in [
            "/health",
            "/api/version",
            "/api/v1/agent/notifications",
            "/api/v1/agent/stream",
            "/api/v1/agent/metrics",
            "/api/v1/monitor/ingest",
            "/api/v1/monitor/notifications",
            "/api/admin/v1/ObservabilityService/GetOverview",
            "/pb/admin/v1/ObservabilityService/ListLogs",
        ] {
            assert!(endpoint("POST", route).is_none());
        }
        assert_eq!(
            endpoint("GET", "/api/admin/v1/session"),
            endpoint("POST", "/pb/admin/v1/AuthService/GetSession")
        );
    }
}

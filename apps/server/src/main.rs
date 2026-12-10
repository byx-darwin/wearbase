//! Laravel application entry point served by Volo-HTTP.

#![allow(
    clippy::multiple_crate_versions,
    reason = "Laravel and Volo use different versions of transitive dependencies"
)]

mod bounded_file;
mod deployment;
mod logging;
pub mod order_logging;
mod volo_adapter;

use std::{
    net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr},
    process::ExitCode,
    sync::Arc,
};

use anyhow::{Context, Error, Result};
use laravel::{
    Application, config::Env, console::Console, foundation::ApplicationBuilder, http::Streamed,
};
use secrecy::SecretString;
use tokio::net::TcpListener;
use volo::net::DefaultIncoming;
use volo_http::server::Server;
use wearbase_server::{
    api,
    domain::{
        EnterpriseProvider, IdentityVerifier, MockEnterpriseProvider, NoopIdentityVerifier,
        RateLimiter, WecomIdentityVerifier,
    },
    pb_http,
    service::{
        AppConfig, AppState, RateLimitStore, SystemClock, parse_enterprise_provider,
        rate_limit_namespace,
    },
    short_term::ShortTermStore,
};

laravel::db::migrations!(fn migrations = "../../database/migrations");

laravel::db::migrations!(fn queue_migrations = "database/queue-migrations");

fn main() -> Result<ExitCode> {
    let env = Env::from_process();
    let address = env
        .get::<SocketAddr>("SERVER_ADDR")
        .unwrap_or_else(|| SocketAddr::from(([127, 0, 0, 1], 8080)));
    let public_url = env
        .get::<String>("APP_URL")
        .unwrap_or_else(|| default_app_url(address));
    logging::check_legacy_config(&env)?;
    let file_filter = bounded_file::filter(&env);
    env.validate()?;

    let result = application(env)?
        .with_env("APP_URL", public_url)
        .with_config(move |config, _| {
            config.server.host = address.ip().to_string();
            config.server.port = address.port();
        })
        .booted(|_| async {
            logging::check_legacy_variables()?;
            Ok::<_, laravel::Error>(())
        })
        .with_logging(move |layers, _| logging::install(layers, file_filter))
        .with_commands(|commands, _| {
            commands.add::<VoloServe>();
        })
        .run();
    Ok(result)
}

fn default_app_url(address: SocketAddr) -> String {
    let ip = match address.ip() {
        IpAddr::V4(ip) if ip.is_unspecified() => IpAddr::V4(Ipv4Addr::LOCALHOST),
        IpAddr::V6(ip) if ip.is_unspecified() => IpAddr::V6(Ipv6Addr::LOCALHOST),
        ip => ip,
    };
    format!("http://{}", SocketAddr::new(ip, address.port()))
}

fn enterprise_verifier(env: &Env, config: &AppConfig) -> Arc<dyn IdentityVerifier> {
    if config.test_identities {
        return Arc::new(MockEnterpriseProvider);
    }
    if config.enterprise == Some(EnterpriseProvider::Wecom) {
        let wecom = || {
            let corp_id = env.get::<String>("WECOM_CORP_ID")?;
            let agent_id = env.get::<String>("WECOM_AGENT_ID")?;
            let secret = env.get::<String>("WECOM_APP_SECRET")?;
            let origin = config.public_origin.as_deref()?;
            WecomIdentityVerifier::new(
                corp_id,
                agent_id,
                SecretString::from(secret),
                &format!("{origin}/login/callback"),
            )
        };
        if let Some(verifier) = wecom() {
            return Arc::new(verifier);
        }
        tracing::warn!(
            "enterprise WeCom sign-in is disabled until its HTTPS origin and application \
             configuration are available"
        );
    }
    Arc::new(NoopIdentityVerifier)
}

fn application(env: Env) -> Result<ApplicationBuilder> {
    let defaults = [
        ("APP_NAME", "wearbase"),
        ("CACHE_STORE", "memory"),
        ("QUEUE_CONNECTION", "redis"),
        ("DB_CONNECTION", "postgres"),
        ("SESSION_DRIVER", "redis"),
    ];

    let app_config = app_config(&env)?;
    // Short-term authentication state (login states, proofs, challenges) is
    // Redis-bound and namespaced per environment so instances sharing one Redis
    // see the same state without cross-environment collisions.
    let short_term_namespace = format!(
        "wearbase:short_term:{}",
        env.get::<String>("APP_ENV")
            .unwrap_or_else(|| "production".to_owned())
    );
    let verifier = enterprise_verifier(&env, &app_config);

    Ok(Application::configure()
        .with_envs(
            defaults
                .into_iter()
                .filter(|(key, _)| env.get::<String>(key).is_none()),
        )
        .replace_env(env)
        .with_config(deployment::configure)
        .with_migrations(migrations())
        .with_migrations(queue_migrations())
        .with_services(move |app| {
            // One Redis connection shared by the single-app rate-limit bucket and
            // the short-term state store. `None` makes both fail closed (`503`).
            let redis_connection = laravel::redis::RedisManager::new(&app.config().redis)
                .default_connection()
                .inspect_err(|error| {
                    tracing::error!(%error, "redis unavailable; failing closed");
                })
                .ok();
            let limiter = match app_config.rate_limit_store {
                RateLimitStore::Memory => {
                    RateLimiter::memory(app_config.rate_limit, app_config.rate_window)
                }
                RateLimitStore::Redis => RateLimiter::redis(
                    app_config.rate_limit,
                    app_config.rate_window,
                    redis_connection.clone(),
                ),
            };
            let store = if app_config.persistent_store {
                wearbase_server::store::Store::sql(ShortTermStore::redis(
                    redis_connection,
                    short_term_namespace.clone(),
                ))
            } else {
                wearbase_server::store::Store::memory()
            };
            app.instance(AppState::with_store(
                app_config.clone(),
                Arc::clone(&verifier),
                Arc::new(SystemClock),
                store,
                limiter,
            ));
        })
        .with_routing(|routing, config| {
            let version = config.section::<deployment::Deployment>().version.clone();

            routing.routes(|routes| {
                routes.get("/health", || async { "ok" });
                routes.get("/stream", || async { streamed_response() });
            });
            routing.routes(pb_http::register);
            routing.api(api::register);
            routing.api(move |routes| {
                routes.get("/version", move || std::future::ready(version.clone()));
            });
            routing.web(|routes| {
                routes.get(
                    "/session",
                    |session: laravel::session::Session| async move { session_counter(&session) },
                );
            });
        }))
}

/// Builds the single-app runtime configuration from the environment, failing
/// closed on an unknown or unsafe channel configuration.
fn app_config(env: &Env) -> Result<AppConfig> {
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

    if let Some(limit) = env.get::<u64>("RATE_LIMIT") {
        config.rate_limit = limit;
    }
    if let Some(window) = env.get::<i64>("RATE_WINDOW_SECONDS") {
        config.rate_window = time::Duration::seconds(window.max(1));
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
    // The rate-limit bucket namespace is derived from the trusted deployment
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

/// Serve the Laravel application through Volo-HTTP.
#[derive(clap::Parser)]
#[command(name = "serve")]
struct VoloServe {
    /// Override the listener host from `SERVER_ADDR`.
    #[arg(long)]
    host: Option<String>,
    /// Override the listener port from `SERVER_ADDR`.
    #[arg(long)]
    port: Option<u16>,
}

#[laravel::console::command(long_running)]
impl VoloServe {
    async fn handle(self, app: &Application, console: &mut Console) -> laravel::Result<()> {
        app.encrypter()
            .context("set APP_KEY before serving Web sessions")?;
        let _file_guard = bounded_file::start(app.config())?;
        let config = &app.config().server;
        let host = self.host.as_deref().unwrap_or(&config.host);
        let port = self.port.unwrap_or(config.port);
        let listener = TcpListener::bind((host, port))
            .await
            .with_context(|| format!("failed to listen on {host} port {port}"))?;
        console.line(format!("Listening on {}", listener.local_addr()?));

        let result = Server::new(volo_adapter::LaravelService(app.clone().into_router()))
            .run(DefaultIncoming::from(listener))
            .await;
        result
            .map_err(Error::from_boxed)
            .context("Volo-HTTP server failed")?;
        Ok(())
    }
}

fn streamed_response() -> Streamed {
    Streamed::channel(|sender| async move {
        sender.send("first\n").await?;
        tokio::time::sleep(std::time::Duration::from_secs(4)).await;
        sender.send("last\n").await?;
        Ok(())
    })
}
fn session_counter(session: &laravel::session::Session) -> String {
    let visits = session
        .get::<u32>("visits")
        .unwrap_or_default()
        .saturating_add(1);
    session.put("visits", visits);
    format!("visits={visits}")
}

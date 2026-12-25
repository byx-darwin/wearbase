//! Application assembly for the Laravel kernel.

use std::sync::Arc;

use anyhow::Result;
use laravel::{Application, config::Env, foundation::ApplicationBuilder};
use secrecy::SecretString;

use crate::{
    admin_bootstrap::AdminBootstrap,
    audit_prune::AuditPrune,
    config, deployment,
    domain::{
        DingtalkIdentityVerifier, EnterpriseProvider, FeishuIdentityVerifier, IdentityVerifier,
        MockEnterpriseProvider, NoopIdentityVerifier, RateLimiter, WecomIdentityVerifier,
    },
    integration_prune::{IntegrationPrune, IntegrationReconcile},
    integrations::IntegrationRuntime,
    routes,
    service::{AppConfig, AppState, Clock, RateLimitStore, SystemClock},
    short_term::ShortTermStore,
    store::Store,
};

laravel::db::migrations!(fn migrations = "../../database/migrations");

laravel::db::migrations!(fn queue_migrations = "database/queue-migrations");

/// Builds the Laravel application used by the server and in-process HTTP tests.
///
/// # Errors
///
/// Returns an error when the application's environment settings are invalid.
pub fn configure(env: Env) -> Result<ApplicationBuilder> {
    configure_with_runtime(env, enterprise_verifier, Arc::new(SystemClock))
}

const DEFAULTS: [(&str, &str); 5] = [
    ("APP_NAME", "wearbase"),
    ("CACHE_STORE", "memory"),
    ("QUEUE_CONNECTION", "redis"),
    ("DB_CONNECTION", "postgres"),
    ("SESSION_DRIVER", "redis"),
];

fn short_term_namespace(env: &Env) -> String {
    // Short-term authentication state (login states, proofs, challenges) is
    // Redis-bound and namespaced per environment so instances sharing one Redis
    // see the same state without cross-environment collisions.
    format!(
        "wearbase:short_term:{}",
        env.get::<String>("APP_ENV")
            .unwrap_or_else(|| "production".to_owned())
    )
}

fn monitoring(
    env: &Env,
    persistent_store: bool,
) -> Result<(
    crate::modules::incident::agent::Gateway,
    crate::integrations::traceway::Recorder,
    Arc<crate::modules::observability::Runtime>,
)> {
    let mut gateway = crate::modules::incident::agent::Gateway::from_env(env)?;
    let mut metrics = crate::integrations::traceway::Traceway::from_env(env)?;
    if env.get::<bool>("WEARBASE_OPS_ENABLED").unwrap_or_default() {
        gateway.enable_ops(env, persistent_store)?;
        metrics.recorder.capture = Some(crate::modules::incident::Capture::default());
    }
    gateway.reader = metrics.reader;
    let monitoring = Arc::new(crate::modules::observability::Runtime::new(
        gateway.reader.clone(),
        env.get::<bool>("WEARBASE_ALERT_EVALUATION_ENABLED")
            .unwrap_or(false)
            && persistent_store,
        gateway.threshold_delivery,
    ));
    Ok((gateway, metrics.recorder, monitoring))
}

pub(crate) fn configure_with_runtime(
    env: Env,
    verifier_for: impl FnOnce(&Env, &AppConfig) -> Arc<dyn IdentityVerifier>,
    clock: Arc<dyn Clock>,
) -> Result<ApplicationBuilder> {
    let app_config = config::from_env(&env)?;
    let outbound = crate::outbound_http::Client::from_env(&env)?;
    let (gateway, recorder, monitoring) = monitoring(&env, app_config.persistent_store)?;
    let monitor_config = monitoring.clone();
    let probes = recorder.dependency_config(&env, app_config.persistent_store)?;
    let redis_probe =
        crate::integrations::traceway::RedisProbe::configured(&env, probes.is_some())?;
    let signals = recorder.signals();
    let capture = recorder.capture.clone();
    let persistent_store = app_config.persistent_store;
    let integrations = Arc::new(IntegrationRuntime::from_env(&env)?);
    let short_term_namespace = short_term_namespace(&env);
    let verifier = verifier_for(&env, &app_config);

    Ok(Application::configure()
        .with_envs(
            DEFAULTS
                .into_iter()
                .filter(|(key, _)| env.get::<String>(key).is_none()),
        )
        .replace_env(env)
        .with_config(move |cfg, env| {
            cfg.set(monitor_config.clone());
            deployment::configure(cfg, env);
            if let Some(signals) = &signals {
                cfg.set(signals.clone());
            }
            if let Some(identity) = &redis_probe {
                cfg.set(identity.clone());
            }
            if let Some(recorder) = &probes {
                cfg.set(recorder.clone());
            }
            if let Some(capture) = &capture {
                cfg.set(capture.clone());
            }
        })
        .with_logging(move |layers, _| {
            layers.layer(crate::outbound_http::OutboundTransportFilter);
            recorder.install(layers);
        })
        .with_migrations(migrations())
        .with_migrations(queue_migrations())
        .with_schedule(move |schedule, _| {
            if persistent_store {
                schedule.command("audit:prune").daily();
                schedule.command("integration-results:prune").daily();
            }
        })
        .with_commands(|commands, _| {
            commands.add::<AdminBootstrap>();
            commands.add::<AuditPrune>();
            commands.add::<IntegrationPrune>();
            commands.add::<IntegrationReconcile>();
        })
        .with_services(move |app| {
            // One Redis connection shared by the interface rate-limit counters and
            // the short-term state store. `None` makes both fail closed (`503`).
            let redis_connection = laravel::redis::RedisManager::new(&app.config().redis)
                .default_connection()
                .inspect_err(|error| {
                    tracing::error!(name: "wearbase.redis.unavailable", %error, "redis unavailable; failing closed");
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
                Store::sql(ShortTermStore::redis(
                    redis_connection,
                    short_term_namespace.clone(),
                ))
            } else {
                Store::memory()
            };
            let mut state = AppState::with_store(
                app_config.clone(),
                Arc::clone(&verifier),
                Arc::clone(&clock),
                store,
                limiter,
            );
            state.monitoring = Arc::clone(&monitoring);
            state.integrations = Arc::clone(&integrations);
            app.instance(outbound.clone());
            app.instance(state);
            app.instance(gateway.clone());
        })
        .with_middleware(|middleware, _| {
            middleware.prepend(crate::http::errors::RenderApiErrors);
        })
        .with_errors(|errors, _| {
            errors.respond(crate::http::errors::capture);
        })
        .with_routing(routes::register))
}

/// Builds the listener router with the protocol error boundary and request IDs.
pub fn router(app: Application) -> axum::Router {
    let catalog = crate::integrations::traceway::Catalog::from_app(&app);
    crate::modules::observability::start(&app, &catalog);
    let router = app.clone().into_router().layer(axum::Extension(catalog));
    let capture = app.config().get::<crate::modules::incident::Capture>();
    if let Some(events) = capture {
        events.start(app.clone());
    }
    if let Some(recorder) = app
        .config()
        .get::<crate::integrations::traceway::Recorder>()
    {
        recorder.start_probes(&app);
    }
    let signals = app
        .config()
        .get::<crate::integrations::traceway::signals::Signals>()
        .cloned();
    let router = if capture.is_some() {
        router.layer(axum::Extension(app))
    } else {
        router
    };
    let router = crate::http::errors::wrap(router);
    if let Some(signals) = signals {
        router.layer(axum::Extension(signals))
    } else {
        router
    }
}

/// Drain the bounded OTLP queues after Volo has stopped accepting requests.
pub async fn shutdown_telemetry(app: &Application) {
    if let Some(signals) = app
        .config()
        .get::<crate::integrations::traceway::signals::Signals>()
        .cloned()
    {
        let _ = tokio::task::spawn_blocking(move || signals.shutdown()).await;
    }
}

fn enterprise_verifier(env: &Env, config: &AppConfig) -> Arc<dyn IdentityVerifier> {
    if config.test_identities {
        return Arc::new(MockEnterpriseProvider);
    }
    if let Some(provider) = config.enterprise {
        if let Some(verifier) =
            configured_enterprise(env, config.public_origin.as_deref(), provider)
        {
            return verifier;
        }
        tracing::warn!(name: "wearbase.enterprise.unavailable", %provider, "enterprise sign-in is unavailable; check application configuration");
    }
    Arc::new(NoopIdentityVerifier)
}

fn configured_enterprise(
    env: &Env,
    origin: Option<&str>,
    provider: EnterpriseProvider,
) -> Option<Arc<dyn IdentityVerifier>> {
    let callback = format!("{}/login/callback", origin?);
    match provider {
        EnterpriseProvider::Wecom => Some(Arc::new(WecomIdentityVerifier::new(
            env.get("WECOM_CORP_ID")?,
            env.get("WECOM_AGENT_ID")?,
            SecretString::from(env.get::<String>("WECOM_APP_SECRET")?),
            &callback,
        )?)),
        EnterpriseProvider::Dingtalk => Some(Arc::new(DingtalkIdentityVerifier::new(
            env.get("DINGTALK_CORP_ID")?,
            env.get("DINGTALK_CLIENT_ID")?,
            SecretString::from(env.get::<String>("DINGTALK_CLIENT_SECRET")?),
            &callback,
        )?)),
        EnterpriseProvider::Feishu => Some(Arc::new(FeishuIdentityVerifier::new(
            env.get("FEISHU_TENANT_KEY")?,
            env.get("FEISHU_APP_ID")?,
            SecretString::from(env.get::<String>("FEISHU_APP_SECRET")?),
            &callback,
        )?)),
    }
}

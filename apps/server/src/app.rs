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

pub(crate) fn configure_with_runtime(
    env: Env,
    verifier_for: impl FnOnce(&Env, &AppConfig) -> Arc<dyn IdentityVerifier>,
    clock: Arc<dyn Clock>,
) -> Result<ApplicationBuilder> {
    let defaults = [
        ("APP_NAME", "wearbase"),
        ("CACHE_STORE", "memory"),
        ("QUEUE_CONNECTION", "redis"),
        ("DB_CONNECTION", "postgres"),
        ("SESSION_DRIVER", "redis"),
    ];

    let app_config = config::from_env(&env)?;
    let persistent_store = app_config.persistent_store;
    let integrations = Arc::new(IntegrationRuntime::from_env(&env)?);
    // Short-term authentication state (login states, proofs, challenges) is
    // Redis-bound and namespaced per environment so instances sharing one Redis
    // see the same state without cross-environment collisions.
    let short_term_namespace = format!(
        "wearbase:short_term:{}",
        env.get::<String>("APP_ENV")
            .unwrap_or_else(|| "production".to_owned())
    );
    let verifier = verifier_for(&env, &app_config);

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
            state.integrations = Arc::clone(&integrations);
            app.instance(state);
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
    crate::http::errors::wrap(app.into_router())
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
        tracing::warn!(%provider, "enterprise sign-in is unavailable; check application configuration");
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

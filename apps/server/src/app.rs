//! Application assembly for the Laravel kernel.

use std::sync::Arc;

use anyhow::Result;
use laravel::{Application, config::Env, foundation::ApplicationBuilder};
use secrecy::SecretString;

use crate::{
    admin_bootstrap::AdminBootstrap,
    config, deployment,
    domain::{
        EnterpriseProvider, IdentityVerifier, MockEnterpriseProvider, NoopIdentityVerifier,
        RateLimiter, WecomIdentityVerifier,
    },
    routes,
    service::{AppConfig, AppState, RateLimitStore, SystemClock},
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
    let defaults = [
        ("APP_NAME", "wearbase"),
        ("CACHE_STORE", "memory"),
        ("QUEUE_CONNECTION", "redis"),
        ("DB_CONNECTION", "postgres"),
        ("SESSION_DRIVER", "redis"),
    ];

    let app_config = config::from_env(&env)?;
    // Short-term authentication state (login states, proofs, challenges) is
    // Redis-bound and namespaced per environment so instances sharing one Redis
    // see the same state without cross-environment collisions.
    let short_term_namespace = format!(
        "wearbase:short_term:{}",
        env.get::<String>("APP_ENV")
            .unwrap_or_else(|| "production".to_owned())
    );
    let wecom = configured_wecom(&env, &app_config).map(Arc::new);
    let verifier: Arc<dyn IdentityVerifier> = if app_config.test_identities {
        Arc::new(MockEnterpriseProvider)
    } else if let Some(wecom) = wecom.clone() {
        wecom
    } else {
        Arc::new(NoopIdentityVerifier)
    };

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
        .with_commands(|commands, _| {
            commands.add::<AdminBootstrap>();
        })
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
                Store::sql(ShortTermStore::redis(
                    redis_connection,
                    short_term_namespace.clone(),
                ))
            } else {
                Store::memory()
            };
            app.instance(AppState::with_store(
                app_config.clone(),
                Arc::clone(&verifier),
                Arc::new(SystemClock),
                store,
                limiter,
            ));
            app.instance(wecom.clone());
        })
        .with_routing(routes::register))
}

fn configured_wecom(env: &Env, config: &AppConfig) -> Option<WecomIdentityVerifier> {
    if config.test_identities || config.enterprise != Some(EnterpriseProvider::Wecom) {
        return None;
    }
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
    let verifier = wecom();
    if verifier.is_none() {
        tracing::warn!(
            "enterprise WeCom sign-in is disabled until its HTTPS origin and application \
             configuration are available"
        );
    }
    verifier
}

//! Deployment identity shared by the version endpoint and telemetry.

use laravel::config::{Config, Env};

pub(crate) struct Deployment {
    pub(crate) version: String,
}

pub(crate) fn configure(config: &mut Config, env: &Env) {
    use wearbase_core::VERSION;

    let version = env.get::<String>("APP_VERSION");
    let version = version
        .as_deref()
        .and_then(nonblank)
        .or_else(|| option_env!("APP_BUILD_VERSION").and_then(nonblank))
        .unwrap_or(VERSION);
    config.set(Deployment {
        version: version.to_owned(),
    });
}

fn nonblank(value: &str) -> Option<&str> {
    let value = value.trim();
    (!value.is_empty()).then_some(value)
}

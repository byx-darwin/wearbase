//! Process startup and command dispatch for the `WearBase` server.

#![allow(
    clippy::multiple_crate_versions,
    reason = "Laravel and Volo use different versions of transitive dependencies"
)]

mod bounded_file;
mod console;
mod logging;
pub mod order_logging;
mod volo_adapter;

use std::{
    net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr},
    process::ExitCode,
};

use anyhow::Result;
use laravel::config::Env;
use wearbase_server::app;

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

    let result = app::configure(env)?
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
            commands.add::<console::VoloServe>();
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

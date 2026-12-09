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
};

use anyhow::{Context, Error, Result};
use laravel::{
    Application, config::Env, console::Console, foundation::ApplicationBuilder, http::Streamed,
};
use tokio::net::TcpListener;
use volo::net::DefaultIncoming;
use volo_http::server::Server;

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

    let result = application(env)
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

fn application(env: Env) -> ApplicationBuilder {
    let defaults = [
        ("APP_NAME", "wearbase"),
        ("CACHE_STORE", "memory"),
        ("QUEUE_CONNECTION", "redis"),
        ("DB_CONNECTION", "postgres"),
        ("SESSION_DRIVER", "redis"),
    ];

    Application::configure()
        .with_envs(
            defaults
                .into_iter()
                .filter(|(key, _)| env.get::<String>(key).is_none()),
        )
        .replace_env(env)
        .with_config(deployment::configure)
        .with_migrations(migrations())
        .with_migrations(queue_migrations())
        .with_routing(|routing, config| {
            let version = config.section::<deployment::Deployment>().version.clone();

            routing.routes(|routes| {
                routes.get("/health", || async { "ok" });
                routes.get("/stream", || async { streamed_response() });
            });
            routing.api(move |routes| {
                routes.get("/version", move || std::future::ready(version.clone()));
            });
            routing.web(|routes| {
                routes.get(
                    "/session",
                    |session: laravel::session::Session| async move { session_counter(&session) },
                );
            });
        })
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

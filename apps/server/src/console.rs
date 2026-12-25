//! Volo-HTTP implementation of the Laravel serve command.

use anyhow::{Context, Error};
use laravel::{Application, console::Console};
use tokio::net::TcpListener;
use volo::net::DefaultIncoming;
use volo_http::server::Server;
use wearbase_server::volo_adapter;

use crate::bounded_file;

/// Serve the Laravel application through Volo-HTTP.
#[derive(clap::Parser)]
#[command(name = "serve")]
pub(crate) struct VoloServe {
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

        let result = Server::new(volo_adapter::LaravelService(crate::app::router(
            app.clone(),
        )))
        .run(DefaultIncoming::from(listener))
        .await;
        crate::app::shutdown_telemetry(app).await;
        result
            .map_err(Error::from_boxed)
            .context("Volo-HTTP server failed")?;
        Ok(())
    }
}

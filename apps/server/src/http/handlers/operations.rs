//! Operational health, streaming, and session handlers.

use laravel::{http::Streamed, session::Session};

pub(crate) async fn health() -> &'static str {
    "ok"
}

pub(crate) fn streamed_response() -> Streamed {
    Streamed::channel(|sender| async move {
        sender.send("first\n").await?;
        tokio::time::sleep(std::time::Duration::from_secs(4)).await;
        sender.send("last\n").await?;
        Ok(())
    })
}
pub(crate) async fn session_counter(session: Session) -> String {
    let visits = session
        .get::<u32>("visits")
        .unwrap_or_default()
        .saturating_add(1);
    session.put("visits", visits);
    format!("visits={visits}")
}

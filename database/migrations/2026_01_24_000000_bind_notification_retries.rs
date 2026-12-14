//! Keep notification retry bindings for exactly the lifetime of their result.

use laravel::db::AnyTransaction;

/// Adds nullable digests so historical results remain readable.
///
/// # Errors
///
/// Returns the database error if a column or index cannot be created.
pub async fn migrate(tx: &mut AnyTransaction<'_>) -> laravel::Result<()> {
    for sql in [
        "ALTER TABLE admin_integration_results ADD COLUMN send_key varchar(64), \
         ADD COLUMN send_digest varchar(64)",
        "CREATE UNIQUE INDEX admin_send_key ON admin_integration_results (send_key) \
         WHERE send_key IS NOT NULL",
        "CREATE INDEX admin_send_digest ON admin_integration_results (send_digest, occurred_at DESC) \
         WHERE send_digest IS NOT NULL",
    ] {
        tx.query(sql).statement().await?;
    }
    Ok(())
}

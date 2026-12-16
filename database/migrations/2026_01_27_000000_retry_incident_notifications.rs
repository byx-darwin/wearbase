//! Persist per-revision retry state across notification subscriber reconnects.

use laravel::db::AnyTransaction;

/// # Errors
/// Returns the database error if the notification queue cannot be upgraded.
pub async fn migrate(tx: &mut AnyTransaction<'_>) -> laravel::Result<()> {
    // Earlier snapshots have no enqueue time. Measure their age from the upgrade.
    tx.query(
        "ALTER TABLE wearbase_incident_notifications
         ADD COLUMN queued_at timestamptz NOT NULL DEFAULT statement_timestamp(),
         ADD COLUMN retry_at timestamptz NOT NULL DEFAULT '-infinity',
         ADD COLUMN failures bigint NOT NULL DEFAULT 0",
    )
    .statement()
    .await?;
    Ok(())
}

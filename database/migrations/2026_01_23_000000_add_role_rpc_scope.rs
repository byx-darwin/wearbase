//! Adds optional role-level allowlists for registered protected RPCs.

use laravel::db::AnyTransaction;

/// Adds an optional RPC scope with legacy-compatible defaults.
///
/// # Errors
///
/// Returns a database error if the new column cannot be added.
pub async fn migrate(tx: &mut AnyTransaction<'_>) -> laravel::Result<()> {
    tx.query("ALTER TABLE roles ADD COLUMN allowed_rpcs jsonb
        CHECK (allowed_rpcs IS NULL OR jsonb_typeof(allowed_rpcs) = 'array')")
        .statement()
        .await?;
    Ok(())
}

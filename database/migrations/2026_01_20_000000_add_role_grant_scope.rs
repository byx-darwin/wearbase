//! Stores optional role-delegation allowlists while preserving legacy defaults.

use laravel::db::AnyTransaction;

/// Adds a nullable allowlist to each administrative role.
///
/// # Errors
///
/// Returns a database error if the new column cannot be added.
pub async fn migrate(tx: &mut AnyTransaction<'_>) -> laravel::Result<()> {
    tx.query("ALTER TABLE roles ADD COLUMN grantable_role_ids text")
        .statement()
        .await?;
    Ok(())
}

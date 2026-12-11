//! Stores sealed OSS and COS console credentials alongside the active revision.

use laravel::db::AnyTransaction;

/// Adds the nullable field without changing existing deployment references.
pub async fn migrate(tx: &mut AnyTransaction<'_>) -> laravel::Result<()> {
    tx.query(
        "ALTER TABLE admin_integration_configs
         ADD COLUMN managed_storage_ciphertext text,
         ADD CONSTRAINT admin_integration_configs_managed_storage_check
         CHECK ((credential_ref = 'console-managed') = (managed_storage_ciphertext IS NOT NULL)
            AND (managed_storage_ciphertext IS NULL OR provider IN (1, 2)))",
    )
    .statement()
    .await?;
    Ok(())
}

//! Stores sealed SMTP credentials alongside the active notification revision.

use laravel::db::AnyTransaction;

/// Allows an encrypted console configuration for SMTP and preserves storage records.
pub async fn migrate(tx: &mut AnyTransaction<'_>) -> laravel::Result<()> {
    tx.query(
        "ALTER TABLE admin_integration_configs
         ADD COLUMN managed_smtp_ciphertext text,
         DROP CONSTRAINT admin_integration_configs_managed_storage_check,
         ADD CONSTRAINT admin_integration_configs_managed_connection_check
         CHECK ((credential_ref = 'console-managed') =
                (managed_storage_ciphertext IS NOT NULL OR managed_smtp_ciphertext IS NOT NULL)
            AND (managed_storage_ciphertext IS NULL OR provider IN (1, 2))
            AND (managed_smtp_ciphertext IS NULL OR provider = 7))",
    )
    .statement()
    .await?;
    Ok(())
}

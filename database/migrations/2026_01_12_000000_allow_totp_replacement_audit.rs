//! Extends the audit operation catalog for successful and rejected rotations.

use laravel::db::AnyTransaction;

/// Adds authenticator replacement to the existing audit constraint.
///
/// # Errors
///
/// Returns a database error if the audit constraint cannot be replaced.
pub async fn migrate(tx: &mut AnyTransaction<'_>) -> laravel::Result<()> {
    tx.query("ALTER TABLE admin_audit_events DROP CONSTRAINT admin_audit_events_method_check")
        .statement()
        .await?;
    tx.query(
        "ALTER TABLE admin_audit_events ADD CONSTRAINT admin_audit_events_method_check CHECK          (method IN ('AUDIT_METHOD_ASSIGN_ROLE', 'AUDIT_METHOD_SET_ROLE_PERMISSIONS',          'AUDIT_METHOD_SET_STEP_UP_POLICY', 'AUDIT_METHOD_SET_STORAGE_CONFIG',          'AUDIT_METHOD_SET_NOTIFICATION_CONFIG', 'AUDIT_METHOD_CONFIRM_TOTP_REPLACEMENT'))",
    )
    .statement()
    .await?;
    Ok(())
}

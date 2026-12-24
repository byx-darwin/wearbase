//! Extend the audit method allowlist without rewriting existing events.

use laravel::db::AnyTransaction;

/// # Errors
/// Returns the database error if the new constraint cannot be installed.
pub async fn migrate(tx: &mut AnyTransaction<'_>) -> laravel::Result<()> {
    tx.query(
        "ALTER TABLE admin_audit_events
         DROP CONSTRAINT admin_audit_events_method_check,
         ADD CONSTRAINT admin_audit_events_method_check CHECK (method IN (
            'AUDIT_METHOD_ASSIGN_ROLE', 'AUDIT_METHOD_SET_ROLE_PERMISSIONS',
            'AUDIT_METHOD_SET_STEP_UP_POLICY', 'AUDIT_METHOD_SET_STORAGE_CONFIG',
            'AUDIT_METHOD_SET_NOTIFICATION_CONFIG', 'AUDIT_METHOD_CONFIRM_TOTP_REPLACEMENT',
            'AUDIT_METHOD_SAVE_DEPARTMENT', 'AUDIT_METHOD_CONFIRM_PROFILE_EMAIL',
            'AUDIT_METHOD_UPDATE_USER', 'AUDIT_METHOD_SAVE_SMS_SCENE',
            'AUDIT_METHOD_SAVE_MENU_RULE', 'AUDIT_METHOD_REVIEW_INCIDENT',
            'AUDIT_METHOD_REVIEW_APPLICATION'))",
    )
    .statement()
    .await?;
    Ok(())
}

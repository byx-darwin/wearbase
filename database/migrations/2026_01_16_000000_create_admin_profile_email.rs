//! Persists user-owned encrypted email verification and authorization state.

use laravel::db::AnyTransaction;

/// Creates personal email storage and registers its audit operation.
///
/// # Errors
///
/// Returns a database error if a schema statement fails.
pub async fn migrate(tx: &mut AnyTransaction<'_>) -> laravel::Result<()> {
    for statement in [
        "CREATE TABLE admin_profile_emails (
            user_id varchar(255) PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE,
            encrypted_state text NOT NULL
        )",
        "ALTER TABLE admin_audit_events DROP CONSTRAINT admin_audit_events_method_check",
        "ALTER TABLE admin_audit_events ADD CONSTRAINT admin_audit_events_method_check CHECK (
            method IN ('AUDIT_METHOD_ASSIGN_ROLE', 'AUDIT_METHOD_SET_ROLE_PERMISSIONS',
            'AUDIT_METHOD_SET_STEP_UP_POLICY', 'AUDIT_METHOD_SET_STORAGE_CONFIG',
            'AUDIT_METHOD_SET_NOTIFICATION_CONFIG', 'AUDIT_METHOD_CONFIRM_TOTP_REPLACEMENT',
            'AUDIT_METHOD_SAVE_DEPARTMENT', 'AUDIT_METHOD_CONFIRM_PROFILE_EMAIL')
        )",
    ] {
        tx.query(statement).statement().await?;
    }
    Ok(())
}

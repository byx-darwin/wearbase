//! Persists presentation overrides for registered admin menus.

use laravel::db::AnyTransaction;

/// Stores revisioned overrides and allows the menu mutation audit method.
///
/// # Errors
/// Returns the database error if the schema cannot be updated.
pub async fn migrate(tx: &mut AnyTransaction<'_>) -> laravel::Result<()> {
    for statement in [
        "CREATE TABLE admin_menu_rules (path text PRIMARY KEY CHECK (octet_length(path) BETWEEN 1 \
         AND 128), title text CHECK (octet_length(title) BETWEEN 1 AND 120), sort_order integer \
         CHECK (sort_order BETWEEN 0 AND 10000), hidden boolean, revision bigint NOT NULL CHECK \
         (revision >= 1))",
        "ALTER TABLE admin_audit_events DROP CONSTRAINT admin_audit_events_method_check",
        "ALTER TABLE admin_audit_events ADD CONSTRAINT admin_audit_events_method_check CHECK \
         (method IN ('AUDIT_METHOD_ASSIGN_ROLE', 'AUDIT_METHOD_SET_ROLE_PERMISSIONS', \
         'AUDIT_METHOD_SET_STEP_UP_POLICY', 'AUDIT_METHOD_SET_STORAGE_CONFIG', \
         'AUDIT_METHOD_SET_NOTIFICATION_CONFIG', 'AUDIT_METHOD_CONFIRM_TOTP_REPLACEMENT', \
         'AUDIT_METHOD_SAVE_DEPARTMENT', 'AUDIT_METHOD_CONFIRM_PROFILE_EMAIL', \
         'AUDIT_METHOD_UPDATE_USER', 'AUDIT_METHOD_SAVE_SMS_SCENE', \
         'AUDIT_METHOD_SAVE_MENU_RULE'))",
    ] {
        tx.query(statement).statement().await?;
    }
    Ok(())
}

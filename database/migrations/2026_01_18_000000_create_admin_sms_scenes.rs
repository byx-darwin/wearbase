//! Persists domestic SMS verification scene metadata and its audit classification.

use laravel::db::AnyTransaction;

/// Creates scenes that reference existing templates and extends the audit check.
///
/// # Errors
///
/// Returns a database error if the scene catalog cannot be initialized.
pub async fn migrate(tx: &mut AnyTransaction<'_>) -> laravel::Result<()> {
    for statement in [
        "CREATE TABLE admin_sms_scenes (
            id varchar(32) PRIMARY KEY,
            name varchar(128) NOT NULL UNIQUE,
            provider integer NOT NULL CHECK (provider IN (5, 6)),
            template_id varchar(64) NOT NULL,
            ttl_seconds integer NOT NULL CHECK (ttl_seconds BETWEEN 30 AND 1800),
            resend_seconds integer NOT NULL CHECK (resend_seconds BETWEEN 1 AND ttl_seconds),
            max_attempts integer NOT NULL CHECK (max_attempts BETWEEN 1 AND 10),
            revision bigint NOT NULL CHECK (revision >= 1),
            FOREIGN KEY (provider, template_id) REFERENCES admin_notification_templates(provider, \
         template_id))",
        "CREATE INDEX admin_sms_scenes_template ON admin_sms_scenes (provider, template_id)",
        "ALTER TABLE admin_audit_events DROP CONSTRAINT admin_audit_events_method_check",
        "ALTER TABLE admin_audit_events ADD CONSTRAINT admin_audit_events_method_check CHECK \
         (method IN (
           'AUDIT_METHOD_ASSIGN_ROLE', 'AUDIT_METHOD_SET_ROLE_PERMISSIONS', \
         'AUDIT_METHOD_SET_STEP_UP_POLICY',
           'AUDIT_METHOD_SET_STORAGE_CONFIG', 'AUDIT_METHOD_SET_NOTIFICATION_CONFIG',
           'AUDIT_METHOD_CONFIRM_TOTP_REPLACEMENT', 'AUDIT_METHOD_SAVE_DEPARTMENT',
           'AUDIT_METHOD_CONFIRM_PROFILE_EMAIL', 'AUDIT_METHOD_UPDATE_USER', \
         'AUDIT_METHOD_SAVE_SMS_SCENE'))",
    ] {
        tx.query(statement).statement().await?;
    }
    Ok(())
}

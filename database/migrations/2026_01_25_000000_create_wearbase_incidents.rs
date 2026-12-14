//! Durable incident leases, review revisions and notification acknowledgements.

use laravel::db::AnyTransaction;

/// # Errors
/// Returns the database error if the schema cannot be upgraded.
pub async fn migrate(tx: &mut AnyTransaction<'_>) -> laravel::Result<()> {
    for statement in [
        "CREATE TABLE wearbase_incidents (
            id text PRIMARY KEY CHECK (id ~ '^[0-9a-f]{32}$'),
            category text NOT NULL, summary text NOT NULL, request_id text NOT NULL DEFAULT '',
            version text NOT NULL, occurrences bigint NOT NULL DEFAULT 1,
            created_at bigint NOT NULL, updated_at bigint NOT NULL,
            status text NOT NULL DEFAULT 'pending' CHECK (status IN (
                'pending','diagnosing','diagnosed','awaiting_review','approved','validating',
                'prepared','rejected','failed')),
            diagnosis text NOT NULL DEFAULT '', patch text NOT NULL DEFAULT '',
            base_commit text NOT NULL DEFAULT '', patch_sha256 text NOT NULL DEFAULT '',
            reviewer_id text NOT NULL DEFAULT '', review_note text NOT NULL DEFAULT '',
            report text NOT NULL DEFAULT '', mr_title text NOT NULL DEFAULT '', mr_body text NOT NULL DEFAULT '',
            revision bigint NOT NULL DEFAULT 1, notify_pending boolean NOT NULL DEFAULT true,
            attempts integer NOT NULL DEFAULT 0, next_attempt bigint NOT NULL DEFAULT 0,
            lease_until bigint NOT NULL DEFAULT 0, event_id text NOT NULL DEFAULT '',
            acknowledged boolean NOT NULL DEFAULT false, receipt_digest text NOT NULL DEFAULT '')",
        "CREATE INDEX incidents_pending ON wearbase_incidents (next_attempt, created_at)
         WHERE status IN ('pending','approved','diagnosing','validating')",
        "CREATE UNIQUE INDEX incidents_lease ON wearbase_incidents (event_id) WHERE event_id <> ''",
        "CREATE INDEX incidents_notifications ON wearbase_incidents (updated_at) WHERE notify_pending",
        "CREATE INDEX incidents_timeline ON wearbase_incidents (created_at DESC, id DESC)",
        "ALTER TABLE admin_audit_events DROP CONSTRAINT admin_audit_events_method_check",
        "ALTER TABLE admin_audit_events ADD CONSTRAINT admin_audit_events_method_check CHECK \
         (method IN ('AUDIT_METHOD_ASSIGN_ROLE', 'AUDIT_METHOD_SET_ROLE_PERMISSIONS', \
         'AUDIT_METHOD_SET_STEP_UP_POLICY', 'AUDIT_METHOD_SET_STORAGE_CONFIG', \
         'AUDIT_METHOD_SET_NOTIFICATION_CONFIG', 'AUDIT_METHOD_CONFIRM_TOTP_REPLACEMENT', \
         'AUDIT_METHOD_SAVE_DEPARTMENT', 'AUDIT_METHOD_CONFIRM_PROFILE_EMAIL', \
         'AUDIT_METHOD_UPDATE_USER', 'AUDIT_METHOD_SAVE_SMS_SCENE', \
         'AUDIT_METHOD_SAVE_MENU_RULE', 'AUDIT_METHOD_REVIEW_INCIDENT'))",
    ] {
        tx.query(statement).statement().await?;
    }
    Ok(())
}

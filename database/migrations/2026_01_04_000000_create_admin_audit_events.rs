//! Adds metadata-only audit events for the sensitive administration RPCs.

use laravel::db::AnyTransaction;

/// Creates the event table and grants audit read access to the built-in admin.
pub async fn migrate(tx: &mut AnyTransaction<'_>) -> laravel::Result<()> {
    tx.query(
        "CREATE TABLE admin_audit_events (\
            id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, \
            request_id varchar(128) NOT NULL, actor_user_id varchar(255) NOT NULL, \
            method text NOT NULL CHECK (method IN (\
                'AUDIT_METHOD_ASSIGN_ROLE', 'AUDIT_METHOD_SET_ROLE_PERMISSIONS', 'AUDIT_METHOD_SET_STEP_UP_POLICY'\
            )), \
            occurred_at bigint NOT NULL, outcome text NOT NULL, business_code integer NOT NULL, \
            CHECK ((outcome = 'AUDIT_OUTCOME_SUCCEEDED' AND business_code = 200) OR \
                   (outcome = 'AUDIT_OUTCOME_REJECTED' AND business_code >= 40000))\
         )",
    )
    .statement()
    .await?;
    tx.query(
        "CREATE INDEX admin_audit_events_request_id ON admin_audit_events (request_id, id DESC)",
    )
    .statement()
    .await?;
    tx.query(
        "CREATE INDEX admin_audit_events_occurred_at ON admin_audit_events (occurred_at, id)",
    )
    .statement()
    .await?;
    tx.query(
        "INSERT INTO permissions (code, name) VALUES ('audit:read', '读取审计记录') \
         ON CONFLICT (code) DO NOTHING",
    )
    .statement()
    .await?;
    tx.query(
        "WITH grant_added AS (\
            INSERT INTO role_permissions (role_id, permission_code) \
            SELECT id, 'audit:read' FROM roles WHERE id = 'admin' \
            ON CONFLICT DO NOTHING RETURNING role_id\
         ) \
         UPDATE roles SET revision = revision + 1 WHERE id IN (SELECT role_id FROM grant_added)",
    )
    .statement()
    .await?;
    Ok(())
}

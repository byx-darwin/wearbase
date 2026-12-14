//! Adds durable interface limit overrides and their management permission.

use laravel::db::AnyTransaction;

/// Creates one revisioned override per canonical admin RPC.
pub async fn migrate(tx: &mut AnyTransaction<'_>) -> laravel::Result<()> {
    tx.query(
        "CREATE TABLE admin_endpoint_limits (\
            endpoint text PRIMARY KEY, revision bigint NOT NULL CHECK (revision >= 1), \
            max_requests integer, window_seconds integer, \
            CHECK ((max_requests IS NULL AND window_seconds IS NULL) OR \
                   (max_requests IS NOT NULL AND window_seconds IS NOT NULL AND \
                    max_requests BETWEEN 1 AND 1000000 AND window_seconds BETWEEN 1 AND 3600))\
         )",
    )
    .statement()
    .await?;
    tx.query(
        "INSERT INTO permissions (code, name) VALUES ('rate-limit:manage', '管理限流配置') \
         ON CONFLICT (code) DO NOTHING",
    )
    .statement()
    .await?;
    tx.query(
        "WITH grant_added AS (\
            INSERT INTO role_permissions (role_id, permission_code) \
            SELECT id, 'rate-limit:manage' FROM roles WHERE id = 'admin' \
            ON CONFLICT DO NOTHING RETURNING role_id\
         ) \
         UPDATE roles SET revision = revision + 1 WHERE id IN (SELECT role_id FROM grant_added)",
    )
    .statement()
    .await?;
    Ok(())
}

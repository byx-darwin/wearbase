//! Adds verification policy defaults and grants management to the built-in administrator.

use laravel::db::AnyTransaction;

/// Creates the per-operation policy table and seeds protected defaults.
pub async fn migrate(tx: &mut AnyTransaction<'_>) -> laravel::Result<()> {
    tx.query(
        "CREATE TABLE admin_step_up_policies (\
           operation text PRIMARY KEY CHECK (operation IN ('ASSIGN_ROLE', 'SET_ROLE_PERMISSIONS')), \
           required boolean NOT NULL, \
           ttl_seconds integer NOT NULL CHECK (ttl_seconds BETWEEN 30 AND 600), \
           revision bigint NOT NULL CHECK (revision >= 1)\
         )",
    )
    .statement()
    .await?;
    tx.query(
        "INSERT INTO admin_step_up_policies (operation, required, ttl_seconds, revision) VALUES \
         ('ASSIGN_ROLE', true, 120, 1), ('SET_ROLE_PERMISSIONS', true, 120, 1)",
    )
    .statement()
    .await?;
    tx.query(
        "INSERT INTO permissions (code, name) VALUES ('security:policy:manage', '管理二次验证策略') \
         ON CONFLICT (code) DO NOTHING",
    )
    .statement()
    .await?;
    tx.query(
        "WITH grant_added AS (\
           INSERT INTO role_permissions (role_id, permission_code) SELECT id, 'security:policy:manage' \
           FROM roles WHERE id = 'admin' ON CONFLICT DO NOTHING RETURNING role_id\
         ) \
         UPDATE roles SET revision = revision + 1 WHERE id IN (SELECT role_id FROM grant_added)",
    )
    .statement()
    .await?;
    Ok(())
}

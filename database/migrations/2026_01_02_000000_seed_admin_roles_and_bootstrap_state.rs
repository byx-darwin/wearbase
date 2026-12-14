//! Seeds the v0.1 permission catalog and built-in roles for fresh PostgreSQL installs.

use laravel::db::AnyTransaction;

/// Seeds built-in role defaults and stores a marker for the first admin binding.
pub async fn migrate(tx: &mut AnyTransaction<'_>) -> laravel::Result<()> {
    tx.query(
        "CREATE TABLE admin_bootstrap (singleton boolean PRIMARY KEY CHECK (singleton), \
         subject varchar(255) NOT NULL, created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP)",
    )
    .statement()
    .await?;
    tx.query(
        "INSERT INTO permissions (code, name) VALUES ('user:read', '查看用户'), \
         ('role:read', '查看角色'), ('permission:read', '查看权限'), \
         ('access:review', '审批申请'), ('user:role:assign', '分配角色'), \
         ('role:permission:write', '配置角色权限') ON CONFLICT (code) DO NOTHING",
    )
    .statement()
    .await?;
    tx.query(
        "WITH new_roles AS (\
           INSERT INTO roles (id, name) VALUES ('admin', 'Admin'), \
             ('reviewer', 'Reviewer'), ('viewer', 'Viewer') \
           ON CONFLICT DO NOTHING RETURNING id\
         ) \
         INSERT INTO role_permissions (role_id, permission_code) \
         SELECT grants.role_id, grants.permission_code FROM (VALUES \
           ('admin', 'user:read'), ('admin', 'role:read'), ('admin', 'permission:read'), \
           ('admin', 'access:review'), ('admin', 'user:role:assign'), ('admin', 'role:permission:write'), \
           ('reviewer', 'access:review'), ('reviewer', 'user:read'), ('reviewer', 'role:read'), \
           ('reviewer', 'user:role:assign'), ('viewer', 'user:read')\
         ) AS grants(role_id, permission_code) JOIN new_roles ON new_roles.id = grants.role_id \
         ON CONFLICT DO NOTHING",
    )
    .statement()
    .await?;
    Ok(())
}

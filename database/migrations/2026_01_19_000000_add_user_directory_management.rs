//! Tracks successful logins and grants user record management to the built-in admin.

use laravel::db::AnyTransaction;

/// Adds a nullable last-login event time and the built-in admin grant.
///
/// # Errors
///
/// Returns the database error if the schema or grant cannot be updated.
pub async fn migrate(tx: &mut AnyTransaction<'_>) -> laravel::Result<()> {
    for statement in [
        "ALTER TABLE users ADD COLUMN last_login_at bigint",
        "INSERT INTO permissions(code, name) VALUES ('user:manage', '管理用户') ON CONFLICT DO NOTHING",
        "INSERT INTO role_permissions(role_id, permission_code) VALUES ('admin', 'user:manage')
         ON CONFLICT DO NOTHING",
        "UPDATE roles SET revision = revision + 1 WHERE id = 'admin'",
    ] {
        tx.query(statement).statement().await?;
    }
    Ok(())
}

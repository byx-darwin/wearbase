//! Adds the department directory and preserves existing users and applications.

use laravel::db::AnyTransaction;

/// Creates the department directory and grants management to the built-in admin.
///
/// # Errors
///
/// Returns the database error if a schema change or permission grant fails.
pub async fn migrate(tx: &mut AnyTransaction<'_>) -> laravel::Result<()> {
    for statement in [
        "CREATE TABLE admin_departments (
            id varchar(32) PRIMARY KEY,
            name varchar(80) NOT NULL CHECK (length(name) > 0),
            parent_id varchar(32) REFERENCES admin_departments(id),
            revision bigint NOT NULL CHECK (revision > 0),
            CHECK (id <> parent_id)
        )",
        "CREATE UNIQUE INDEX admin_departments_sibling_names ON admin_departments
         (coalesce(parent_id, ''), lower(name))",
        "CREATE INDEX admin_departments_parent_idx ON admin_departments(parent_id)",
        "ALTER TABLE access_applications ADD COLUMN department_id varchar(32)
         REFERENCES admin_departments(id)",
        "CREATE INDEX access_applications_department_idx ON access_applications(department_id)
         WHERE department_id IS NOT NULL",
        "ALTER TABLE users ADD COLUMN department_id varchar(32) REFERENCES admin_departments(id)",
        "CREATE INDEX users_department_idx ON users(department_id) WHERE department_id IS NOT NULL",
        "INSERT INTO permissions(code, name) VALUES ('department:manage', '管理部门')
         ON CONFLICT DO NOTHING",
        "INSERT INTO role_permissions(role_id, permission_code) VALUES ('admin', 'department:manage')
         ON CONFLICT DO NOTHING",
        "UPDATE roles SET revision = revision + 1 WHERE id = 'admin'",
        "ALTER TABLE admin_audit_events DROP CONSTRAINT admin_audit_events_method_check",
        "ALTER TABLE admin_audit_events ADD CONSTRAINT admin_audit_events_method_check CHECK
         (method IN ('AUDIT_METHOD_ASSIGN_ROLE', 'AUDIT_METHOD_SET_ROLE_PERMISSIONS',
          'AUDIT_METHOD_SET_STEP_UP_POLICY', 'AUDIT_METHOD_SET_STORAGE_CONFIG',
          'AUDIT_METHOD_SET_NOTIFICATION_CONFIG', 'AUDIT_METHOD_CONFIRM_TOTP_REPLACEMENT',
          'AUDIT_METHOD_SAVE_DEPARTMENT'))",
    ] {
        tx.query(statement).statement().await?;
    }
    Ok(())
}

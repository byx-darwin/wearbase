//! Adds test-only integration configuration, templates, and operation history.

use laravel::db::AnyTransaction;

/// Extends the existing security catalog and creates the integration tables.
pub async fn migrate(tx: &mut AnyTransaction<'_>) -> laravel::Result<()> {
    for statement in [
        "ALTER TABLE admin_step_up_policies DROP CONSTRAINT admin_step_up_policies_operation_check",
        "ALTER TABLE admin_step_up_policies ADD CONSTRAINT admin_step_up_policies_operation_check \
         CHECK (operation IN ('ASSIGN_ROLE', 'SET_ROLE_PERMISSIONS', 'SET_OSS_CONFIG', \
         'SET_COS_CONFIG', 'SET_AWS_SMS_CONFIG', 'SET_AMAZON_SES_CONFIG'))",
        "INSERT INTO admin_step_up_policies (operation, required, ttl_seconds, revision) VALUES \
         ('SET_OSS_CONFIG', true, 120, 1), ('SET_COS_CONFIG', true, 120, 1), \
         ('SET_AWS_SMS_CONFIG', true, 120, 1), ('SET_AMAZON_SES_CONFIG', true, 120, 1)",
        "ALTER TABLE admin_audit_events DROP CONSTRAINT admin_audit_events_method_check",
        "ALTER TABLE admin_audit_events ADD CONSTRAINT admin_audit_events_method_check CHECK (method IN (\
         'AUDIT_METHOD_ASSIGN_ROLE', 'AUDIT_METHOD_SET_ROLE_PERMISSIONS', 'AUDIT_METHOD_SET_STEP_UP_POLICY', \
         'AUDIT_METHOD_SET_STORAGE_CONFIG', 'AUDIT_METHOD_SET_NOTIFICATION_CONFIG'))",
        "INSERT INTO permissions (code, name) VALUES \
         ('storage:configure', '配置测试对象存储'), ('storage:test', '执行对象存储测试'), \
         ('storage:read', '查看对象存储测试结果'), ('notification:configure', '配置通知沙箱'), \
         ('notification:template', '管理通知模板'), ('notification:test', '执行通知沙箱测试'), \
         ('notification:read', '查看通知测试结果') ON CONFLICT DO NOTHING",
        "WITH added AS (INSERT INTO role_permissions (role_id, permission_code) \
         SELECT roles.id, permissions.code FROM roles CROSS JOIN permissions WHERE roles.id = 'admin' \
         AND permissions.code IN ('storage:configure', 'storage:test', 'storage:read', \
           'notification:configure', 'notification:template', 'notification:test', 'notification:read') \
         ON CONFLICT DO NOTHING RETURNING role_id) \
         UPDATE roles SET revision = revision + 1 WHERE id IN (SELECT role_id FROM added)",
        "CREATE TABLE admin_integration_configs (provider integer PRIMARY KEY CHECK (provider BETWEEN 1 AND 4), \
            credential_ref varchar(48) NOT NULL, revision bigint NOT NULL CHECK (revision >= 1))",
        "CREATE TABLE admin_notification_templates (provider integer NOT NULL CHECK (provider IN (3, 4)), \
            template_id varchar(64) NOT NULL, revision bigint NOT NULL CHECK (revision >= 1), \
            template jsonb NOT NULL, PRIMARY KEY (provider, template_id))",
        "CREATE TABLE admin_integration_results (id varchar(32) PRIMARY KEY, provider integer NOT NULL, \
            family text NOT NULL, operation text NOT NULL, status text NOT NULL, target text NOT NULL, \
            reason text, occurred_at bigint NOT NULL, credential_ref varchar(48) NOT NULL, message_id text, \
            CHECK ((family = 'storage' AND provider IN (1, 2) AND operation IN ('PUT', 'GET')) OR \
                  (family = 'notification' AND provider IN (3, 4) AND operation = 'SEND')), \
            CHECK (status IN ('PENDING', 'SUCCEEDED', 'FAILED')))",
        "CREATE INDEX admin_integration_results_expiration ON admin_integration_results (family, occurred_at, id)",
        "CREATE UNIQUE INDEX admin_integration_results_message ON admin_integration_results \
         (provider, credential_ref, message_id) WHERE message_id IS NOT NULL",
    ] {
        tx.query(statement).statement().await?;
    }
    Ok(())
}

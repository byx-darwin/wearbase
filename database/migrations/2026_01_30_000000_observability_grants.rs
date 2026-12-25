//! Extend the audit method allowlist without rewriting existing events.

use laravel::db::AnyTransaction;

/// # Errors
/// Returns the database error if the new constraint cannot be installed.
pub async fn migrate(tx: &mut AnyTransaction<'_>) -> laravel::Result<()> {
    tx.query(
        "ALTER TABLE admin_audit_events
         ADD COLUMN monitor_query jsonb,
         DROP CONSTRAINT admin_audit_events_method_check,
         ADD CONSTRAINT admin_audit_events_method_check CHECK (method IN (
            'AUDIT_METHOD_ASSIGN_ROLE', 'AUDIT_METHOD_SET_ROLE_PERMISSIONS',
            'AUDIT_METHOD_SET_STEP_UP_POLICY', 'AUDIT_METHOD_SET_STORAGE_CONFIG',
            'AUDIT_METHOD_SET_NOTIFICATION_CONFIG', 'AUDIT_METHOD_CONFIRM_TOTP_REPLACEMENT',
            'AUDIT_METHOD_SAVE_DEPARTMENT', 'AUDIT_METHOD_CONFIRM_PROFILE_EMAIL',
            'AUDIT_METHOD_UPDATE_USER', 'AUDIT_METHOD_SAVE_SMS_SCENE',
            'AUDIT_METHOD_SAVE_MENU_RULE', 'AUDIT_METHOD_REVIEW_INCIDENT',
            'AUDIT_METHOD_REVIEW_APPLICATION',
            'AUDIT_METHOD_SAVE_ALERT_RULE',
            'AUDIT_METHOD_SET_ALERT_RULE_ENABLED',
            'AUDIT_METHOD_LIST_LOGS',
            'AUDIT_METHOD_GET_TRACE',
            'AUDIT_METHOD_LIST_TRACES',
            'AUDIT_METHOD_LIST_SLOW_OPERATIONS'))",
    )
    .statement()
    .await?;
    tx.query(
        "INSERT INTO permissions (code, name) VALUES
           ('observability:dashboard:read', '查看监控总览'),
           ('observability:metrics:read', '查看接口指标'),
           ('observability:traces:read', '查看调用链'),
           ('observability:logs:read', '查看日志'),
           ('observability:postgres:read', '查看数据库监控'),
           ('observability:redis:read', '查看缓存监控'),
           ('observability:alerts:read', '查看告警规则'),
           ('observability:alerts:manage', '管理告警规则')
         ON CONFLICT (code) DO NOTHING",
    )
    .statement()
    .await?;
    tx.query(
        "WITH added AS (
          INSERT INTO role_permissions(role_id,permission_code)
          SELECT r.id,p.code FROM roles r CROSS JOIN permissions p
          WHERE r.id='admin' AND p.code IN \
         ('observability:dashboard:read','observability:metrics:read','observability:traces:read',\
         'observability:logs:read','observability:postgres:read','observability:redis:read','\
         observability:alerts:read','observability:alerts:manage')
          ON CONFLICT DO NOTHING RETURNING role_id
         ) UPDATE roles SET revision=revision+1 WHERE id IN (SELECT role_id FROM added)",
    )
    .statement()
    .await?;
    Ok(())
}

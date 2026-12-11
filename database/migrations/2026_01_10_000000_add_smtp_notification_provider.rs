//! Adds SMTP configuration and a separate relay acceptance state.

use laravel::db::AnyTransaction;

/// Preserves historical provider IDs and extends the notification catalog.
pub async fn migrate(tx: &mut AnyTransaction<'_>) -> laravel::Result<()> {
    for statement in [
        "ALTER TABLE admin_step_up_policies DROP CONSTRAINT admin_step_up_policies_operation_check",
        "ALTER TABLE admin_step_up_policies ADD CONSTRAINT admin_step_up_policies_operation_check
         CHECK (operation IN ('ASSIGN_ROLE', 'SET_ROLE_PERMISSIONS', 'SET_OSS_CONFIG',
         'SET_COS_CONFIG', 'SET_AWS_SMS_CONFIG', 'SET_AMAZON_SES_CONFIG',
         'SET_ALIYUN_SMS_CONFIG', 'SET_TENCENT_SMS_CONFIG', 'SET_SMTP_CONFIG'))",
        "INSERT INTO admin_step_up_policies (operation, required, ttl_seconds, revision)
         VALUES ('SET_SMTP_CONFIG', true, 120, 1)",
        "ALTER TABLE admin_integration_configs DROP CONSTRAINT admin_integration_configs_provider_check,
         ADD CONSTRAINT admin_integration_configs_provider_check CHECK (provider BETWEEN 1 AND 7)",
        "ALTER TABLE admin_notification_templates DROP CONSTRAINT admin_notification_templates_provider_check,
         ADD CONSTRAINT admin_notification_templates_provider_check CHECK (provider IN (3, 4, 5, 6, 7))",
        "ALTER TABLE admin_integration_results DROP CONSTRAINT admin_integration_results_check,
         DROP CONSTRAINT admin_integration_results_status_check,
         ADD CONSTRAINT admin_integration_results_check CHECK (
          (family = 'storage' AND provider IN (1, 2) AND operation IN ('PUT', 'GET'))
          OR (family = 'notification' AND provider IN (3, 4, 5, 6, 7) AND operation = 'SEND')),
         ADD CONSTRAINT admin_integration_results_status_check CHECK (
          status IN ('PENDING', 'SUCCEEDED', 'FAILED') OR (provider = 7 AND status = 'ACCEPTED'))",
    ] {
        tx.query(statement).statement().await?;
    }
    Ok(())
}

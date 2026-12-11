//! Adds Alibaba Cloud and Tencent Cloud domestic SMS and encrypted receipt targets.

use laravel::db::AnyTransaction;

/// Extends provider catalogs and preserves all historical provider IDs.
pub async fn migrate(tx: &mut AnyTransaction<'_>) -> laravel::Result<()> {
    for statement in [
        "ALTER TABLE admin_step_up_policies DROP CONSTRAINT admin_step_up_policies_operation_check",
        "ALTER TABLE admin_step_up_policies ADD CONSTRAINT admin_step_up_policies_operation_check
         CHECK (operation IN ('ASSIGN_ROLE', 'SET_ROLE_PERMISSIONS', 'SET_OSS_CONFIG',
         'SET_COS_CONFIG', 'SET_AWS_SMS_CONFIG', 'SET_AMAZON_SES_CONFIG',
         'SET_ALIYUN_SMS_CONFIG', 'SET_TENCENT_SMS_CONFIG'))",
        "INSERT INTO admin_step_up_policies (operation, required, ttl_seconds, revision) VALUES
         ('SET_ALIYUN_SMS_CONFIG', true, 120, 1), ('SET_TENCENT_SMS_CONFIG', true, 120, 1)",
        "ALTER TABLE admin_integration_configs DROP CONSTRAINT admin_integration_configs_provider_check,
         ADD CONSTRAINT admin_integration_configs_provider_check CHECK (provider BETWEEN 1 AND 6)",
        "ALTER TABLE admin_notification_templates DROP CONSTRAINT admin_notification_templates_provider_check,
         ADD CONSTRAINT admin_notification_templates_provider_check CHECK (provider IN (3, 4, 5, 6))",
        "ALTER TABLE admin_integration_results DROP CONSTRAINT admin_integration_results_check,
         ADD CONSTRAINT admin_integration_results_check CHECK (
          (family = 'storage' AND provider IN (1, 2) AND operation IN ('PUT', 'GET'))
          OR (family = 'notification' AND provider IN (3, 4, 5, 6) AND operation = 'SEND')),
         ADD COLUMN sms_target_ciphertext text",
    ] {
        tx.query(statement).statement().await?;
    }
    Ok(())
}

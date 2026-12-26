//! Remove operation verification without changing login bindings or audit history.

use laravel::db::AnyTransaction;

/// Retire grants, RPC restrictions and configuration in one transaction.
///
/// # Errors
/// Returns the database error if any part of the cleanup fails.
pub async fn migrate(tx: &mut AnyTransaction<'_>) -> laravel::Result<()> {
    // Preserve NULL (inherited) and [] (explicit deny-all) as distinct scopes.
    // Increment each affected role's revision once even if both grants changed.
    for statement in [
        "WITH removed AS (
             DELETE FROM role_permissions WHERE permission_code = 'security:policy:manage'
             RETURNING role_id
         ), retired AS (
             SELECT ARRAY['SecurityService/VerifyStepUp', 'SecurityService/ListStepUpPolicies',
                          'SecurityService/SetStepUpPolicy'] AS names
         )
         UPDATE roles SET allowed_rpcs = allowed_rpcs - retired.names, revision = revision + 1
         FROM retired WHERE id IN (SELECT role_id FROM removed)
            OR jsonb_exists_any(allowed_rpcs, retired.names)",
        "DELETE FROM permissions WHERE code = 'security:policy:manage'",
        "DELETE FROM admin_endpoint_limits WHERE endpoint IN
            ('SecurityService/VerifyStepUp', 'SecurityService/ListStepUpPolicies',
             'SecurityService/SetStepUpPolicy')",
        "DELETE FROM admin_menu_rules WHERE path = '/admin/security/step-up'",
        "DELETE FROM admin_confirmations WHERE starts_with(method, 'step_up.')",
        "DROP TABLE admin_step_up_policies",
    ] {
        tx.query(statement).statement().await?;
    }
    Ok(())
}

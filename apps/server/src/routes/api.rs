//! Admin JSON routes within Laravel's API group.

use laravel::routing::Router;

use crate::http::handlers::api::{
    apply, assign_role, begin_totp_binding, complete_enterprise_login, get_application,
    get_session, list_audit_events, list_permissions, list_roles, list_step_up_policies,
    list_users, logout, review, set_role_permissions, set_step_up_policy, start_login,
    verify_step_up, verify_totp,
};

/// Registers the admin API routes under the `/api` prefix.
pub fn register(routes: &mut Router) {
    routes.post("/admin/v1/AuthService/StartLogin", start_login);
    routes.post(
        "/admin/v1/AuthService/CompleteEnterpriseLogin",
        complete_enterprise_login,
    );
    routes.post("/admin/v1/AccessService/Apply", apply);
    routes.post("/admin/v1/AccessService/GetApplication", get_application);
    routes.post("/admin/v1/AccessService/Review", review);
    routes.post("/admin/v1/AuthService/BeginTotpBinding", begin_totp_binding);
    routes.post("/admin/v1/AuthService/VerifyTotp", verify_totp);
    routes.post("/admin/v1/AuthService/Logout", logout);
    routes.post("/admin/v1/IamService/ListUsers", list_users);
    routes.post("/admin/v1/IamService/ListRoles", list_roles);
    routes.post("/admin/v1/IamService/ListPermissions", list_permissions);
    routes.post(
        "/admin/v1/IamService/SetRolePermissions",
        set_role_permissions,
    );
    routes.post("/admin/v1/IamService/AssignRole", assign_role);
    routes.post("/admin/v1/SecurityService/VerifyStepUp", verify_step_up);
    routes.post(
        "/admin/v1/SecurityService/ListStepUpPolicies",
        list_step_up_policies,
    );
    routes.post(
        "/admin/v1/SecurityService/SetStepUpPolicy",
        set_step_up_policy,
    );
    routes.post("/admin/v1/AuditService/ListEvents", list_audit_events);
    routes.get("/admin/v1/session", get_session);
}

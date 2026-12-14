//! Admin JSON routes within Laravel's API group.

use laravel::{http::Request, prelude::Inject, routing::Router};

use crate::{
    domain::quota::ENDPOINTS,
    http::handlers::api::{
        apply, assign_role, begin_totp_binding, complete_enterprise_login, get_application,
        get_rate_limit_rule, get_session, list_audit_events, list_permissions,
        list_rate_limit_rules, list_roles, list_step_up_policies, list_users, logout, review,
        set_rate_limit_rule, set_role_permissions, set_step_up_policy, start_login, verify_step_up,
        verify_totp,
    },
    service::AppState,
};

/// Registers the admin API routes under the `/api` prefix.
pub fn register(routes: &mut Router) {
    routes.post(
        "/v1/monitor/ingest",
        crate::http::handlers::monitor::monitor,
    );
    routes.get(
        "/v1/agent/notifications",
        crate::http::handlers::agent::notifications,
    );
    routes.get("/v1/agent/stream", crate::http::handlers::agent::stream);
    routes.get("/v1/agent/metrics", crate::http::handlers::agent::metrics);
    routes.post("/admin/v1/AuthService/StartLogin", start_login);
    routes.post(
        "/admin/v1/AuthService/CompleteEnterpriseLogin",
        complete_enterprise_login,
    );
    routes.post("/admin/v1/AccessService/Apply", apply);
    routes.post("/admin/v1/AccessService/GetApplication", get_application);
    routes.post(
        "/admin/v1/AccessService/ListApplications",
        crate::http::handlers::api::list_access_applications,
    );
    routes.post("/admin/v1/AccessService/Review", review);
    routes.post(
        "/admin/v1/AccessService/ListDepartments",
        crate::http::handlers::api::list_departments,
    );
    routes.post(
        "/admin/v1/AccessService/SaveDepartment",
        crate::http::handlers::api::save_department,
    );
    routes.post("/admin/v1/AuthService/BeginTotpBinding", begin_totp_binding);
    routes.post("/admin/v1/AuthService/VerifyTotp", verify_totp);
    routes.post("/admin/v1/AuthService/Logout", logout);
    register_iam(routes);
    routes.post("/admin/v1/SecurityService/VerifyStepUp", verify_step_up);
    routes.post(
        "/admin/v1/SecurityService/ListStepUpPolicies",
        list_step_up_policies,
    );
    routes.post(
        "/admin/v1/SecurityService/SetStepUpPolicy",
        set_step_up_policy,
    );
    register_audit(routes);
    routes.post(
        "/admin/v1/RateLimitService/ListRules",
        list_rate_limit_rules,
    );
    routes.post("/admin/v1/RateLimitService/GetRule", get_rate_limit_rule);
    routes.post(
        "/admin/v1/RateLimitService/SetDefaultRule",
        crate::http::handlers::api::set_default_rate_limit_rule,
    );
    routes.post("/admin/v1/RateLimitService/SetRule", set_rate_limit_rule);
    routes.get("/admin/v1/session", get_session);
    for endpoint in ENDPOINTS {
        let method = endpoint.name();
        if method == "ProfileService/ConfirmEmail" {
            routes.post(
                "/admin/v1/ProfileService/ConfirmEmail",
                crate::http::handlers::api::confirm_profile_email,
            );
        } else if method.starts_with("ProfileService/") {
            routes.post(
                &format!("/admin/v1/{method}"),
                move |app: Inject<AppState>, request: Request| async move {
                    crate::http::handlers::api::dispatch_profile_email(app, request, method).await
                },
            );
        }
        if method == "AuthService/ConfirmTotpReplacement" {
            routes.post(
                "/admin/v1/AuthService/ConfirmTotpReplacement",
                crate::http::handlers::api::confirm_totp_replacement,
            );
        } else if crate::domain::quota::is_totp_replacement(method) {
            routes.post(
                &format!("/admin/v1/{method}"),
                move |app: Inject<AppState>, request: Request| async move {
                    crate::http::handlers::api::dispatch_totp_replacement(app, request, method)
                        .await
                },
            );
        }
        if method.starts_with("StorageService/") || method.starts_with("NotificationService/") {
            routes.post(
                &format!("/admin/v1/{method}"),
                move |app: Inject<AppState>, request: Request| async move {
                    crate::http::handlers::api::dispatch_integration(app, request, method).await
                },
            );
        }
    }
}

fn register_audit(routes: &mut Router) {
    routes.post("/admin/v1/AuditService/ListEvents", list_audit_events);
    routes.post(
        "/admin/v1/AuditService/ListIncidents",
        crate::http::handlers::api::list_incidents,
    );
    routes.post(
        "/admin/v1/AuditService/GetIncident",
        crate::http::handlers::api::get_incident,
    );
    routes.post(
        "/admin/v1/AuditService/ReviewIncident",
        crate::http::handlers::api::review_incident,
    );
}

fn register_iam(routes: &mut Router) {
    use crate::http::handlers::api::{
        list_api_resources, list_menu_rules, save_menu_rule, update_user,
    };

    routes.post("/admin/v1/IamService/ListUsers", list_users);
    routes.post("/admin/v1/IamService/UpdateUser", update_user);
    routes.post("/admin/v1/IamService/ListRoles", list_roles);
    routes.post("/admin/v1/IamService/ListPermissions", list_permissions);
    routes.post("/admin/v1/IamService/ListApiResources", list_api_resources);
    routes.post("/admin/v1/IamService/ListMenuRules", list_menu_rules);
    routes.post("/admin/v1/IamService/SaveMenuRule", save_menu_rule);
    routes.post(
        "/admin/v1/IamService/SetRolePermissions",
        set_role_permissions,
    );
    routes.post("/admin/v1/IamService/AssignRole", assign_role);
}

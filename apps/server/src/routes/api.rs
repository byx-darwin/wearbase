//! Admin JSON routes within Laravel's API group.

use laravel::{http::Request, prelude::Inject, routing::Router};

use crate::{
    modules::{
        audit::handler::list_audit_events,
        iam::handler::{
            assign_role, list_permissions, list_roles, list_step_up_policies, list_users,
            set_role_permissions, set_step_up_policy, verify_step_up,
        },
        identity::handler::{
            apply, begin_totp_binding, complete_enterprise_login, get_application, get_session,
            logout, review, start_login, verify_totp,
        },
        quota::{
            domain::ENDPOINTS,
            handler::{get_rate_limit_rule, list_rate_limit_rules, set_rate_limit_rule},
        },
    },
    service::AppState,
};

/// Registers the admin API routes under the `/api` prefix.
pub fn register(routes: &mut Router) {
    routes.post(
        "/v1/monitor/ingest",
        crate::modules::incident::monitor::monitor,
    );
    routes.get(
        "/v1/agent/notifications",
        crate::modules::incident::socket::notifications,
    );
    routes.get("/v1/agent/stream", crate::modules::incident::socket::stream);
    routes.get(
        "/v1/agent/metrics",
        crate::modules::incident::socket::metrics,
    );
    routes.post("/admin/v1/AuthService/StartLogin", start_login);
    routes.post(
        "/admin/v1/AuthService/CompleteEnterpriseLogin",
        complete_enterprise_login,
    );
    routes.post("/admin/v1/AccessService/Apply", apply);
    routes.post("/admin/v1/AccessService/GetApplication", get_application);
    routes.post(
        "/admin/v1/AccessService/ListApplications",
        crate::modules::identity::handler::list_access_applications,
    );
    routes.post("/admin/v1/AccessService/Review", review);
    routes.post(
        "/admin/v1/AccessService/ListDepartments",
        crate::modules::organization::handler::list_departments,
    );
    routes.post(
        "/admin/v1/AccessService/SaveDepartment",
        crate::modules::organization::handler::save_department,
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
        crate::modules::quota::handler::set_default_rate_limit_rule,
    );
    routes.post("/admin/v1/RateLimitService/SetRule", set_rate_limit_rule);
    routes.get("/admin/v1/session", get_session);
    register_catalog(routes);
}

fn register_catalog(routes: &mut Router) {
    for endpoint in ENDPOINTS {
        let method = endpoint.name();
        if method == "ProfileService/ConfirmEmail" {
            routes.post(
                "/admin/v1/ProfileService/ConfirmEmail",
                crate::modules::identity::handler::confirm_profile_email,
            );
        } else if method.starts_with("ProfileService/") {
            routes.post(
                &format!("/admin/v1/{method}"),
                move |app: Inject<AppState>, request: Request| async move {
                    crate::modules::identity::handler::dispatch_profile_email(app, request, method)
                        .await
                },
            );
        }
        if method == "AuthService/ConfirmTotpReplacement" {
            routes.post(
                "/admin/v1/AuthService/ConfirmTotpReplacement",
                crate::modules::identity::handler::confirm_totp_replacement,
            );
        } else if crate::modules::quota::domain::is_totp_replacement(method) {
            routes.post(
                &format!("/admin/v1/{method}"),
                move |app: Inject<AppState>, request: Request| async move {
                    crate::modules::identity::handler::dispatch_totp_replacement(
                        app, request, method,
                    )
                    .await
                },
            );
        }
        if method.starts_with("ObservabilityService/") {
            routes.post(
                &format!("/admin/v1/{method}"),
                move |app: Inject<AppState>, request: Request| async move {
                    crate::modules::observability::handler::dispatch(&app, &request, method).await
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
        crate::modules::incident::handler::list_incidents,
    );
    routes.post(
        "/admin/v1/AuditService/GetIncident",
        crate::modules::incident::handler::get_incident,
    );
    routes.post(
        "/admin/v1/AuditService/ReviewIncident",
        crate::modules::incident::handler::review_incident,
    );
}

fn register_iam(routes: &mut Router) {
    use crate::modules::iam::handler::{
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

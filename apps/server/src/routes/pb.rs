//! Protobuf admin routes with their full wire paths.

use laravel::{http::Request, prelude::Inject, routing::Router};

use crate::{http::handlers::pb_http::dispatch_pb, service::AppState};

/// Registers the PB admin routes (no `/api` prefix, no middleware group — the
/// dispatcher performs its own same-origin and CSRF checks).
pub fn register(routes: &mut Router) {
    macro_rules! pb_route {
        ($path:literal, $method:literal) => {
            routes.post(
                $path,
                move |app: Inject<AppState>, request: Request| async move {
                    dispatch_pb(app, request, $method).await
                },
            );
        };
    }

    pb_route!("/pb/admin/v1/AuthService/StartLogin", "StartLogin");
    pb_route!(
        "/pb/admin/v1/AuthService/CompleteEnterpriseLogin",
        "CompleteEnterpriseLogin"
    );
    pb_route!("/pb/admin/v1/AccessService/Apply", "Apply");
    pb_route!(
        "/pb/admin/v1/AccessService/GetApplication",
        "GetApplication"
    );
    pb_route!("/pb/admin/v1/AccessService/Review", "Review");
    pb_route!(
        "/pb/admin/v1/AuthService/BeginTotpBinding",
        "BeginTotpBinding"
    );
    pb_route!("/pb/admin/v1/AuthService/VerifyTotp", "VerifyTotp");
    pb_route!("/pb/admin/v1/AuthService/Logout", "Logout");
    pb_route!("/pb/admin/v1/AuthService/GetSession", "GetSession");
    pb_route!("/pb/admin/v1/IamService/ListUsers", "ListUsers");
    pb_route!("/pb/admin/v1/IamService/ListRoles", "ListRoles");
    pb_route!("/pb/admin/v1/IamService/ListPermissions", "ListPermissions");
    pb_route!(
        "/pb/admin/v1/IamService/SetRolePermissions",
        "SetRolePermissions"
    );
    pb_route!("/pb/admin/v1/IamService/AssignRole", "AssignRole");
    pb_route!("/pb/admin/v1/AuditService/ListEvents", "ListEvents");
    pb_route!("/pb/admin/v1/SecurityService/VerifyStepUp", "VerifyStepUp");
    pb_route!(
        "/pb/admin/v1/SecurityService/ListStepUpPolicies",
        "ListStepUpPolicies"
    );
    pb_route!(
        "/pb/admin/v1/SecurityService/SetStepUpPolicy",
        "SetStepUpPolicy"
    );
}

//! JSON handlers for iam.

use laravel::{
    http::{Request, Response},
    prelude::Inject,
};
use serde_json::{Value, json};

use crate::{
    http::handlers::api::{
        audited_write, check_rate_limit, check_write_binding, error, parse_body, resolve_session,
        success,
    },
    proto::admin::v1,
    service::{self, AppState},
};

// ── IamService ─────────────────────────────────────────────────────────────

fn user_json(item: &v1::UserItem) -> Value {
    let mut view = json!(item);
    // JSON clients expect an array even when an approved user has no roles.
    if let Some(view) = view.as_object_mut() {
        view.insert("roleIds".to_owned(), json!(item.role_ids));
    }
    view
}

fn role_json(item: &v1::RoleItem) -> Value {
    let mut view = json!(item);
    if let Some(view) = view.as_object_mut() {
        view.insert("permissions".to_owned(), json!(item.permissions));
    }
    view
}

pub(crate) async fn update_user(app: Inject<AppState>, request: Request) -> Response {
    audited_write(
        &app,
        &request,
        crate::modules::audit::domain::SensitiveOperation::UpdateUser,
        super::user_directory::update,
        |response| user_json(&response),
    )
    .await
}

pub(crate) async fn list_users(app: Inject<AppState>, request: Request) -> Response {
    if let Some(response) = check_rate_limit(&app, &request).await {
        return response;
    }
    let session = match resolve_session(&app, &request).await {
        Ok(session) => session,
        Err(err) => return error(err),
    };
    let body: v1::ListUsersRequest = match parse_body(&request) {
        Ok(body) => body,
        Err(err) => return error(err),
    };
    let principal = match service::resolve_principal(&app, &session).await {
        Ok(principal) => principal,
        Err(err) => return error(err),
    };
    match super::service::list_users(&app, &principal, body.page_size, &body.page_token).await {
        Ok(response) => success(json!({
            "items": response.items.iter().map(user_json).collect::<Vec<_>>(),
            "nextPageToken": response.next_page_token,
        })),
        Err(err) => error(err),
    }
}

pub(crate) async fn list_roles(app: Inject<AppState>, request: Request) -> Response {
    if let Some(response) = check_rate_limit(&app, &request).await {
        return response;
    }
    let session = match resolve_session(&app, &request).await {
        Ok(session) => session,
        Err(err) => return error(err),
    };
    let body: v1::ListRolesRequest = match parse_body(&request) {
        Ok(body) => body,
        Err(err) => return error(err),
    };
    let principal = match service::resolve_principal(&app, &session).await {
        Ok(principal) => principal,
        Err(err) => return error(err),
    };
    match super::service::list_roles(&app, &principal, body.page_size, &body.page_token).await {
        Ok(response) => success(json!({
            "items": response.items.iter().map(role_json).collect::<Vec<_>>(),
            "nextPageToken": response.next_page_token,
        })),
        Err(err) => error(err),
    }
}

pub(crate) async fn list_permissions(app: Inject<AppState>, request: Request) -> Response {
    if let Some(response) = check_rate_limit(&app, &request).await {
        return response;
    }
    let session = match resolve_session(&app, &request).await {
        Ok(session) => session,
        Err(err) => return error(err),
    };
    let body: v1::ListPermissionsRequest = match parse_body(&request) {
        Ok(body) => body,
        Err(err) => return error(err),
    };
    let principal = match service::resolve_principal(&app, &session).await {
        Ok(principal) => principal,
        Err(err) => return error(err),
    };
    match super::service::list_permissions(&principal, body.page_size, &body.page_token) {
        Ok(response) => success(json!({
            "items": serde_json::to_value(&response.items).unwrap_or(Value::Null),
            "nextPageToken": response.next_page_token,
        })),
        Err(err) => error(err),
    }
}

pub(crate) async fn list_api_resources(app: Inject<AppState>, request: Request) -> Response {
    if let Some(response) = check_rate_limit(&app, &request).await {
        return response;
    }
    let session = match resolve_session(&app, &request).await {
        Ok(session) => session,
        Err(err) => return error(err),
    };
    if let Err(err) = parse_body::<v1::ListApiResourcesRequest>(&request) {
        return error(err);
    }
    let principal = match service::resolve_principal(&app, &session).await {
        Ok(principal) => principal,
        Err(err) => return error(err),
    };
    match super::service::list_api_resources(&principal) {
        Ok(response) => success(json!({ "items": response.items })),
        Err(err) => error(err),
    }
}

pub(crate) async fn list_menu_rules(app: Inject<AppState>, request: Request) -> Response {
    if let Some(response) = check_rate_limit(&app, &request).await {
        return response;
    }
    let result = async {
        let _: v1::ListMenuRulesRequest = parse_body(&request)?;
        let session = resolve_session(&app, &request).await?;
        service::resolve_principal(&app, &session).await?;
        super::menu_rules::list(&app).await
    }
    .await;
    match result {
        Ok(response) => success(json!({ "items": response.items })),
        Err(err) => error(err),
    }
}

pub(crate) async fn save_menu_rule(app: Inject<AppState>, request: Request) -> Response {
    audited_write(
        &app,
        &request,
        crate::modules::audit::domain::SensitiveOperation::SaveMenuRule,
        super::menu_rules::save,
        |response| json!(response),
    )
    .await
}

pub(crate) async fn set_role_permissions(app: Inject<AppState>, request: Request) -> Response {
    audited_write(
        &app,
        &request,
        crate::modules::audit::domain::SensitiveOperation::SetRolePermissions,
        super::service::set_role_permissions_with_audit,
        |response| {
            let mut view = serde_json::Map::from_iter([
                ("revision".to_owned(), json!(response.revision.to_string())),
                ("permissions".to_owned(), json!(response.permissions)),
            ]);
            if let Some(scope) = response.grant_scope {
                view.insert("grantScope".to_owned(), json!({"roleIds": scope.role_ids}));
            }
            if let Some(scope) = response.rpc_scope {
                view.insert("rpcScope".to_owned(), json!({"rpcNames": scope.rpc_names}));
            }
            Value::Object(view)
        },
    )
    .await
}

pub(crate) async fn assign_role(app: Inject<AppState>, request: Request) -> Response {
    audited_write(
        &app,
        &request,
        crate::modules::audit::domain::SensitiveOperation::AssignRole,
        super::service::assign_role_with_audit,
        |response| json!({"revision": response.revision.to_string(), "roleIds": response.role_ids}),
    )
    .await
}

pub(crate) async fn verify_step_up(app: Inject<AppState>, request: Request) -> Response {
    if let Some(response) = check_rate_limit(&app, &request).await {
        return response;
    }
    let body: v1::VerifyStepUpRequest = match parse_body(&request) {
        Ok(body) => body,
        Err(err) => return error(err),
    };
    let session = match resolve_session(&app, &request).await {
        Ok(session) => session,
        Err(err) => return error(err),
    };
    if let Err(err) = check_write_binding(&app, &request, &session) {
        return error(err);
    }
    let principal = match service::resolve_principal(&app, &session).await {
        Ok(principal) => principal,
        Err(err) => return error(err),
    };
    match super::security::verify_step_up(&app, &principal, &session.token, &body) {
        Ok(response) => success(
            json!({"stepUpToken": response.step_up_token, "expiresAt": response.expires_at}),
        ),
        Err(err) => error(err),
    }
}

pub(crate) async fn list_step_up_policies(app: Inject<AppState>, request: Request) -> Response {
    if let Some(response) = check_rate_limit(&app, &request).await {
        return response;
    }
    if let Err(err) = parse_body::<v1::ListStepUpPoliciesRequest>(&request) {
        return error(err);
    }
    let session = match resolve_session(&app, &request).await {
        Ok(session) => session,
        Err(err) => return error(err),
    };
    let principal = match service::resolve_principal(&app, &session).await {
        Ok(principal) => principal,
        Err(err) => return error(err),
    };
    match super::security::list_step_up_policies(&app, &principal, &session.token).await {
        Ok(response) => success(json!({
            "items": response.items.iter().map(step_up_policy_json).collect::<Vec<_>>(),
        })),
        Err(err) => error(err),
    }
}

pub(crate) async fn set_step_up_policy(app: Inject<AppState>, request: Request) -> Response {
    audited_write(
        &app,
        &request,
        crate::modules::audit::domain::SensitiveOperation::SetStepUpPolicy,
        crate::modules::audit::service::write_step_up_policy,
        |response| step_up_policy_json(&response),
    )
    .await
}

fn step_up_policy_json(item: &v1::StepUpPolicyItem) -> Value {
    json!({
        "operation": v1::StepUpOperation::try_from(item.operation)
            .unwrap_or(v1::StepUpOperation::Unspecified).as_str_name(),
        "required": item.required,
        "ttlSeconds": item.ttl_seconds,
        "revision": item.revision.to_string(),
    })
}

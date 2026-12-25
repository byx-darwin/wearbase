//! JSON handlers for organization.

use laravel::{
    http::{Request, Response},
    prelude::Inject,
};
use serde_json::{Value, json};

use crate::{
    http::handlers::api::{
        audited_write, check_rate_limit, error, parse_body, resolve_session, success,
    },
    proto::admin::v1,
    service::{self, AppState},
};

pub(crate) async fn list_departments(app: Inject<AppState>, request: Request) -> Response {
    if let Some(response) = check_rate_limit(&app, &request).await {
        return response;
    }
    let body: v1::ListDepartmentsRequest = match parse_body(&request) {
        Ok(body) => body,
        Err(err) => return error(err),
    };
    let principal = if body.application_proof.is_some() {
        None
    } else {
        let session = match resolve_session(&app, &request).await {
            Ok(session) => session,
            Err(err) => return error(err),
        };
        match service::resolve_principal(&app, &session).await {
            Ok(principal) => Some(principal),
            Err(err) => return error(err),
        }
    };
    match super::service::list(&app, principal.as_ref(), &body, app.now()).await {
        Ok(response) => success(json!({"items": response.items})),
        Err(err) => error(err),
    }
}

pub(crate) async fn save_department(app: Inject<AppState>, request: Request) -> Response {
    audited_write(
        &app,
        &request,
        crate::modules::audit::domain::SensitiveOperation::SaveDepartment,
        super::service::save,
        |response| serde_json::to_value(response).unwrap_or(Value::Null),
    )
    .await
}

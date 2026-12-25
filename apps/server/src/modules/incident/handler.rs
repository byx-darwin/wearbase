//! JSON handlers for incident.

use laravel::{
    http::{Request, Response},
    prelude::Inject,
};
use serde_json::json;

use crate::{
    http::handlers::api::{
        audited_write, check_rate_limit, error, parse_body, resolve_session, success,
    },
    service::{self, AppState},
};

pub(crate) async fn list_incidents(app: Inject<AppState>, request: Request) -> Response {
    if let Some(response) = check_rate_limit(&app, &request).await {
        return response;
    }
    let result = async {
        let session = resolve_session(&app, &request).await?;
        let principal = service::resolve_principal(&app, &session).await?;
        super::service::list(&app, &principal, &session.token, &parse_body(&request)?).await
    }
    .await;
    match result {
        Ok(response) => match response.next_before_id {
            Some(id) => success(json!({"items": response.items, "nextBeforeId": id})),
            None => success(json!({"items": response.items})),
        },
        Err(err) => error(err),
    }
    .with_header("cache-control", "no-store")
}

pub(crate) async fn get_incident(app: Inject<AppState>, request: Request) -> Response {
    if let Some(response) = check_rate_limit(&app, &request).await {
        return response;
    }
    let result = async {
        let session = resolve_session(&app, &request).await?;
        let principal = service::resolve_principal(&app, &session).await?;
        super::service::get(&app, &principal, &session.token, &parse_body(&request)?).await
    }
    .await;
    match result {
        Ok(response) => success(json!(response)),
        Err(err) => error(err),
    }
    .with_header("cache-control", "no-store")
}

pub(crate) async fn review_incident(app: Inject<AppState>, request: Request) -> Response {
    audited_write(
        &app,
        &request,
        crate::modules::audit::domain::SensitiveOperation::ReviewIncident,
        super::service::review,
        |response| json!(response),
    )
    .await
    .with_header("cache-control", "no-store")
}

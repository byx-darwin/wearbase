//! JSON handlers for audit.

use laravel::{
    http::{Request, Response},
    prelude::Inject,
};
use serde_json::json;

use crate::{
    http::handlers::api::{check_rate_limit, error, parse_body, resolve_session, success},
    proto::admin::v1,
    service::{self, AppState},
};

pub(crate) async fn list_audit_events(app: Inject<AppState>, request: Request) -> Response {
    if let Some(response) = check_rate_limit(&app, &request).await {
        return response;
    }
    let session = match resolve_session(&app, &request).await {
        Ok(session) => session,
        Err(err) => return error(err),
    };
    let principal = match service::resolve_principal(&app, &session).await {
        Ok(principal) => principal,
        Err(err) => return error(err),
    };
    let body: v1::ListEventsRequest = match parse_body(&request) {
        Ok(body) => body,
        Err(err) => return error(err),
    };
    match super::service::list_events(&app, &principal, &session.token, &body).await {
        Ok(response) => match response.next_before_event_id {
            Some(id) => {
                success(json!({"items": response.items, "nextBeforeEventId": id.to_string()}))
            }
            None => success(json!({"items": response.items})),
        },
        Err(err) => error(err),
    }
}

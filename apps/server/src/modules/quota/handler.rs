//! JSON handlers for quota.

use laravel::{
    http::{Request, Response},
    prelude::Inject,
};
use serde_json::{Value, json};

use crate::{
    http::handlers::api::{
        check_rate_limit, check_write_binding, error, parse_body, resolve_session, success,
    },
    proto::admin::v1,
    service::{self, AppState},
};

pub(crate) async fn list_rate_limit_rules(app: Inject<AppState>, request: Request) -> Response {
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
    if let Err(err) = parse_body::<v1::ListRateLimitRulesRequest>(&request) {
        return error(err);
    }
    match super::service::list_rules(&app, &principal, &session.token).await {
        Ok(response) => success(json!({
            "items": response.items.iter().map(rate_limit_rule_json).collect::<Vec<_>>(),
            "defaultRule": response.default_rule.as_ref().map(rate_limit_default_json),
        })),
        Err(err) => error(err),
    }
}

pub(crate) async fn get_rate_limit_rule(app: Inject<AppState>, request: Request) -> Response {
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
    let body: v1::GetRateLimitRuleRequest = match parse_body(&request) {
        Ok(body) => body,
        Err(err) => return error(err),
    };
    match super::service::get_rule(&app, &principal, &session.token, &body).await {
        Ok(response) => success(rate_limit_rule_json(&response)),
        Err(err) => error(err),
    }
}

pub(crate) async fn set_rate_limit_rule(app: Inject<AppState>, request: Request) -> Response {
    if let Some(response) = check_rate_limit(&app, &request).await {
        return response;
    }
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
    let body: v1::SetRateLimitRuleRequest = match parse_body(&request) {
        Ok(body) => body,
        Err(err) => return error(err),
    };
    match super::service::set_rule(&app, &principal, &session.token, &body).await {
        Ok(response) => success(rate_limit_rule_json(&response)),
        Err(err) => error(err),
    }
}

pub(crate) async fn set_default_rate_limit_rule(
    app: Inject<AppState>,
    request: Request,
) -> Response {
    if let Some(response) = check_rate_limit(&app, &request).await {
        return response;
    }
    let result = async {
        let session = resolve_session(&app, &request).await?;
        check_write_binding(&app, &request, &session)?;
        let principal = service::resolve_principal(&app, &session).await?;
        let body = parse_body(&request)?;
        super::service::set_default_rule(&app, &principal, &session.token, &body).await
    }
    .await;
    match result {
        Ok(response) => success(rate_limit_default_json(&response)),
        Err(err) => error(err),
    }
}

fn rate_limit_default_json(item: &v1::RateLimitDefaultItem) -> Value {
    json!({
        "maxRequests": item.max_requests,
        "windowSeconds": item.window_seconds,
        "revision": item.revision.to_string(),
    })
}

fn rate_limit_rule_json(item: &v1::RateLimitRuleItem) -> Value {
    let mut value = json!({
        "endpoint": item.endpoint, "maxRequests": item.max_requests,
        "windowSeconds": item.window_seconds, "revision": item.revision.to_string(), "inherited": item.inherited,
    });
    if let (Some(user_id), Some(data)) = (&item.user_id, value.as_object_mut()) {
        data.insert("userId".to_owned(), json!(user_id));
    }
    value
}

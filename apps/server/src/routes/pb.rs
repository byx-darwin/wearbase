//! Protobuf admin routes with their full wire paths.

use laravel::{http::Request, prelude::Inject, routing::Router};

use crate::{
    domain::endpoint_limit::ENDPOINTS, http::handlers::pb_http::dispatch_pb, service::AppState,
};

/// Registers the PB admin routes (no `/api` prefix, no middleware group — the
/// dispatcher performs its own same-origin and CSRF checks).
pub fn register(routes: &mut Router) {
    for endpoint in ENDPOINTS {
        let rpc = endpoint.name();
        routes.post(
            &format!("/pb/admin/v1/{rpc}"),
            move |app: Inject<AppState>, request: Request| async move {
                dispatch_pb(app, request, rpc).await
            },
        );
    }
}

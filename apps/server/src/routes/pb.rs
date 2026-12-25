//! Protobuf admin routes with their full wire paths.

use laravel::{http::Request, prelude::Inject, routing::Router};

use crate::{
    http::handlers::pb_http::dispatch_pb, modules::quota::domain::ENDPOINTS, service::AppState,
};

/// Registers the PB admin routes (no `/api` prefix, no middleware group — the
/// dispatcher performs its own same-origin and CSRF checks).
pub fn register(routes: &mut Router) {
    for endpoint in ENDPOINTS {
        let rpc = endpoint.name();
        routes.post(
            &endpoint.protobuf_path(),
            move |app: Inject<AppState>, request: Request| async move {
                dispatch_pb(app, request, rpc).await
            },
        );
    }
}

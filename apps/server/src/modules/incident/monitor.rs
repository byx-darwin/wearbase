//! The monitor is local only. Never derive the peer from forwarded headers.

use axum::extract::ConnectInfo;
use http::StatusCode;
use laravel::{
    Application,
    http::{Json, Request, Response},
    prelude::Inject,
};
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;

use crate::modules::incident::{agent::Gateway, repository::monitor::Operation};

pub(crate) async fn monitor(gateway: Inject<Gateway>, request: Request) -> Response {
    let Some(hash) = gateway.monitor else {
        return Response::new(StatusCode::NOT_FOUND);
    };
    let Some(Credential(digest)) = request.extension::<Credential>() else {
        return Response::new(StatusCode::FORBIDDEN);
    };
    if !digest.is_some_and(|d| bool::from(hash.ct_eq(&d))) {
        return Response::new(StatusCode::UNAUTHORIZED);
    }
    if request.extension::<Application>().is_none() {
        return Response::new(StatusCode::SERVICE_UNAVAILABLE);
    }
    let Some(operation) = request
        .content()
        .and_then(|body| Operation::parse(request.path(), body).ok())
    else {
        return Response::new(StatusCode::BAD_REQUEST);
    };
    match operation.execute().await {
        Ok(result) => Response::new(Json(result)),
        Err(_) => Response::new(StatusCode::SERVICE_UNAVAILABLE),
    }
}

#[derive(Clone)]
pub(crate) struct Credential(Option<[u8; 32]>);

// Run before Laravel strips untrusted proxy metadata and before any request logging.
pub(crate) fn prepare<B>(request: &mut http::Request<B>) {
    let unique = request.headers().get_all("x-monitor-token").iter().count() == 1;
    let digest = request
        .headers_mut()
        .remove("x-monitor-token")
        .filter(|v| unique && (32..=256).contains(&v.len()))
        .map(|v| Sha256::digest(v.as_bytes()).into());
    let local = request
        .extensions()
        .get::<ConnectInfo<std::net::SocketAddr>>()
        .is_some_and(|peer| peer.0.ip().to_canonical().is_loopback());
    if local
        && request.uri().query().is_none()
        && !request.headers().keys().any(|k| {
            matches!(k.as_str(), "origin" | "cookie" | "forwarded" | "x-real-ip")
                || k.as_str().starts_with("x-forwarded-")
        })
    {
        request.extensions_mut().insert(Credential(digest));
    }
}

use std::sync::{
    Arc, Mutex,
    atomic::{AtomicBool, Ordering},
};

use axum::{Json, Router, body::Body, routing::get};
use http::StatusCode;
use opentelemetry_sdk::{error::OTelSdkResult, trace::SpanData};
use tower::ServiceExt as _;

use super::*;
use crate::outbound_http::{CallOptions, Client, Operation, Retry, Upstream, UpstreamSettings};

#[derive(Debug, Clone, Default)]
struct Collected(Arc<Mutex<Vec<SpanData>>>);

impl opentelemetry_sdk::trace::SpanExporter for Collected {
    fn export(&self, batch: Vec<SpanData>) -> impl Future<Output = OTelSdkResult> + Send {
        self.0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .extend(batch);
        std::future::ready(Ok(()))
    }
}

#[test]
fn duplicate_parents_are_ignored() {
    let mut headers = HeaderMap::new();
    let value = HeaderValue::from_static("00-11111111111111111111111111111111-1234567890abcdef-01");
    headers.append("traceparent", value.clone());
    assert!(parent(&headers).span().span_context().is_valid());
    headers.append("traceparent", value);
    assert!(!parent(&headers).span().span_context().is_valid());
}

#[tokio::test]
async fn retry_spans_share_server_parent_and_only_trusted_peers_receive_context() -> Result<()> {
    let (send, mut wire) = tokio::sync::mpsc::unbounded_channel();
    let first = Arc::new(AtomicBool::new(true));
    let peer = Router::new().route(
        "/resource",
        get(move |headers: HeaderMap| {
            let _ = send.send(headers.get("traceparent").cloned());
            let status = if first.swap(false, Ordering::Relaxed) {
                StatusCode::SERVICE_UNAVAILABLE
            } else {
                StatusCode::OK
            };
            async move { (status, Json(true)) }
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
    let addr = listener.local_addr()?;
    let client = Client::new([
        Upstream::fixture(
            "trusted",
            addr,
            serde_json::from_str(r#"{"forward_traceparent":true}"#)?,
        )?,
        Upstream::fixture("private", addr, UpstreamSettings::default())?,
    ])?;
    let task = tokio::spawn(async move { axum::serve(listener, peer).await });
    let collected = Collected::default();
    let signals = Signals {
        traces: Some(
            SdkTracerProvider::builder()
                .with_simple_exporter(collected.clone())
                .build(),
        ),
        logs: None,
    };
    let router = Router::new().route(
        "/api/sample",
        get(move || async move {
            for upstream in ["trusted", "private"] {
                let op = Operation::new(upstream, "read", http::Method::GET, &["resource"])
                    .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?
                    .retry(Retry::ReadOnly);
                assert!(
                    client
                        .send_json::<(), bool>(&op, None, CallOptions::default())
                        .await
                        .map_err(|_| StatusCode::BAD_GATEWAY)?
                );
            }
            Ok::<_, StatusCode>(StatusCode::OK)
        }),
    );
    let trace = "11111111111111111111111111111111";
    let req = Request::builder()
        .uri("/api/sample")
        .header("traceparent", format!("00-{trace}-1234567890abcdef-01"))
        .body(Body::empty())?;
    let response = crate::http::errors::wrap(router)
        .layer(axum::Extension(signals))
        .oneshot(req)
        .await?;
    task.abort();
    assert_eq!(response.status(), StatusCode::OK);
    let rows = collected
        .0
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let [retry, success, private, server] = rows.as_slice() else {
        anyhow::bail!("expected three attempts and one server span")
    };
    assert_eq!(server.span_kind, SpanKind::Server);
    assert_eq!(server.parent_span_id.to_string(), "1234567890abcdef");
    for child in [retry, success, private] {
        assert_eq!(child.span_kind, SpanKind::Client);
        assert_eq!(child.parent_span_id, server.span_context.span_id());
        assert_eq!(child.span_context.trace_id().to_string(), trace);
    }
    assert_ne!(retry.span_context.span_id(), success.span_context.span_id());
    assert!(matches!(retry.status, Status::Error { .. }));
    assert_eq!(success.status, Status::Unset);
    for sent in [retry, success] {
        assert_eq!(
            wire.try_recv()?
                .ok_or_else(|| anyhow::anyhow!("missing trusted traceparent"))?,
            format!("00-{trace}-{}-01", sent.span_context.span_id())
        );
    }
    assert_eq!(wire.try_recv()?, None);
    Ok(())
}

#[test]
fn datastore_projection_ignores_arbitrary_names_parameters_and_detached_work() -> Result<()> {
    use tracing_subscriber::layer::SubscriberExt as _;

    let collected = Collected::default();
    let provider = SdkTracerProvider::builder()
        .with_simple_exporter(collected.clone())
        .build();
    let tracer = provider.tracer(SCOPE);
    let context = Context::new().with_span(tracer.start("server"));
    let active = Arc::new(Active {
        id: "local-test".to_owned(),
        context,
        tracer: Some(tracer),
        route: OnceLock::new(),
    });
    let subscriber =
        Registry::default().with(datastore::Datastore.with_filter(filter_fn(datastore::enabled)));
    tracing::subscriber::with_default(subscriber, || {
        drop(tracing::debug_span!(target:"laravel::redis", "redis", db.operation.name = "PING"));
        ACTIVE.sync_scope(Arc::clone(&active), || {
            let request = tracing::info_span!(target:"laravel::request", "request");
            let _enter = request.enter();
            drop(tracing::debug_span!(target:"laravel::db", "db_query",
                db.operation.name = "secret-sentinel",
                db.query.text = "SELECT 'secret-sentinel'",
                db.collection.name = "secret-sentinel"));
            let redis = tracing::debug_span!(target:"laravel::redis", "redis",
                db.operation.name = tracing::field::Empty,
                otel.status_code = tracing::field::Empty,
                error = "secret-sentinel");
            redis.record("db.operation.name", "GET secret-sentinel");
            redis.record("otel.status_code", "error");
        });
    });
    let rows = collected
        .0
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let [sql, redis] = rows.as_slice() else {
        anyhow::bail!("expected only two attached commands")
    };
    assert_eq!(sql.name, "postgresql OTHER");
    assert_eq!(redis.name, "redis OTHER");
    assert!(matches!(redis.status, Status::Error { .. }));
    assert!(!format!("{rows:?}").contains("secret-sentinel"));
    Ok(())
}

//! Opt-in OTLP spans and logs. No global provider, raw URLs, baggage or event formatting.

pub(super) mod datastore;

use std::{
    collections::HashMap,
    sync::{Arc, OnceLock},
};

use anyhow::Result;
use axum::{extract::Request, middleware::Next, response::Response};
use http::{HeaderMap, HeaderValue};
use laravel::foundation::LogLayers;
use opentelemetry::{
    Context, KeyValue,
    logs::{LogRecord as _, Logger as _, LoggerProvider as _, Severity},
    propagation::TextMapPropagator as _,
    trace::{Span as _, SpanKind, Status, TraceContextExt as _, Tracer as _, TracerProvider as _},
};
use opentelemetry_otlp::{LogExporter, SpanExporter, WithExportConfig as _, WithHttpConfig as _};
use opentelemetry_sdk::{
    Resource,
    logs::{SdkLogger, SdkLoggerProvider},
    propagation::TraceContextPropagator,
    trace::{SdkTracer, SdkTracerProvider, Span},
};
use tracing::{Event, Level};
use tracing_subscriber::{Layer, Registry, filter::filter_fn};

use super::{RPC, TIMEOUT, Target, endpoint};

const SCOPE: &str = env!("CARGO_PKG_NAME");
const REQUEST_ID: &str = "request.id";
const STATUS: &str = "http.response.status_code";
const METHOD: &str = "http.request.method";

#[derive(Clone)]
pub(crate) struct Signals {
    traces: Option<SdkTracerProvider>,
    logs: Option<SdkLoggerProvider>,
}

struct Active {
    id: String,
    tracer: Option<SdkTracer>,
    context: Context,
    route: OnceLock<(String, String)>,
}

// Never hold a thread-local OpenTelemetry attach guard over an await.
tokio::task_local! { static ACTIVE: Arc<Active>; }

impl Signals {
    pub(super) fn build(
        target: &Target,
        token: &str,
        client: &reqwest::blocking::Client,
        resource: &Resource,
        traces: bool,
        logs: bool,
    ) -> Result<Option<Self>> {
        if !traces && !logs {
            return Ok(None);
        }
        let headers = || HashMap::from([("Authorization".to_owned(), format!("Bearer {token}"))]);
        let traces = if traces {
            let exporter = SpanExporter::builder()
                .with_http()
                .with_http_client(client.clone())
                .with_endpoint(target.base.join("/api/otel/v1/traces")?.to_string())
                .with_headers(headers())
                .build()
                .map_err(|_| anyhow::anyhow!("invalid Traceway span exporter"))?;
            Some(
                SdkTracerProvider::builder()
                    .with_resource(resource.clone())
                    .with_batch_exporter(exporter)
                    .build(),
            )
        } else {
            None
        };
        let logs = if logs {
            let exporter = LogExporter::builder()
                .with_http()
                .with_http_client(client.clone())
                .with_endpoint(target.base.join("/api/otel/v1/logs")?.to_string())
                .with_headers(headers())
                .build()
                .map_err(|_| anyhow::anyhow!("invalid Traceway log exporter"))?;
            Some(
                SdkLoggerProvider::builder()
                    .with_resource(resource.clone())
                    .with_batch_exporter(exporter)
                    .build(),
            )
        } else {
            None
        };
        Ok(Some(Self { traces, logs }))
    }

    pub(super) fn install(&self, layers: &mut LogLayers) {
        if self.traces.is_some() {
            layers.layer(datastore::Datastore.with_filter(filter_fn(datastore::enabled)));
        }
        if let Some(provider) = &self.logs {
            layers.layer(
                Events(provider.logger(SCOPE)).with_filter(filter_fn(|meta| {
                    meta.is_event()
                        && *meta.level() <= Level::INFO
                        && (meta
                            .module_path()
                            .is_some_and(|m| m.starts_with("wearbase_server::"))
                            || meta.target() == "laravel::errors")
                })),
            );
        }
    }

    pub(crate) fn shutdown(&self) {
        if let Some(provider) = &self.traces {
            let _ = provider.shutdown_with_timeout(TIMEOUT);
        }
        if let Some(provider) = &self.logs {
            let _ = provider.shutdown_with_timeout(TIMEOUT);
        }
    }

    pub(crate) async fn observe(&self, request: Request, next: Next, id: &HeaderValue) -> Response {
        let path = request.uri().path();
        if path.starts_with("/api/admin/v1/ObservabilityService/")
            || path.starts_with("/pb/admin/v1/ObservabilityService/")
            || path.starts_with("/api/v1/agent/")
            || path.starts_with("/api/v1/monitor/")
            || path == "/api/version"
        {
            return next.run(request).await;
        }
        let method = match request.method().as_str() {
            name @ ("GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "HEAD" | "OPTIONS" | "TRACE"
            | "CONNECT") => name.to_owned(),
            _ => "HTTP".to_owned(),
        };
        let id = id.to_str().unwrap_or_default().to_owned();
        let tracer = self.traces.as_ref().map(|p| p.tracer(SCOPE));
        let context = tracer.as_ref().map_or_else(Context::new, |tracer| {
            let span = tracer
                .span_builder(method.clone())
                .with_kind(SpanKind::Server)
                .with_attributes([
                    KeyValue::new(METHOD, method.clone()),
                    KeyValue::new(REQUEST_ID, id.clone()),
                ])
                .start_with_context(tracer, &parent(request.headers()));
            Context::new().with_span(span)
        });
        let active = Active {
            id,
            context,
            tracer,
            route: OnceLock::new(),
        };
        ACTIVE
            .scope(Arc::new(active), async {
                let response = next.run(request).await;
                ACTIVE.with(|a| self.complete(a, method, response.status()));
                response
            })
            .await
    }

    fn complete(&self, active: &Active, method: String, status: http::StatusCode) {
        let span = active.context.span();
        let code = i64::from(status.as_u16());
        span.set_attribute(KeyValue::new(STATUS, code));
        span.set_attribute(KeyValue::new(
            "wearbase.status_class",
            format!("{}xx", code / 100),
        ));
        if status.is_server_error() {
            span.set_status(Status::error("HTTP server error"));
        }
        if let Some(provider) = &self.logs {
            let severity = if status.is_server_error() {
                Severity::Error
            } else if status.is_client_error() {
                Severity::Warn
            } else {
                Severity::Info
            };
            emit(
                &provider.logger(SCOPE),
                severity,
                "http.request.completed",
                Some(active),
                |r| {
                    r.add_attribute(STATUS, code);
                    r.add_attribute(METHOD, method);
                },
            );
        }
        span.end();
    }
}

fn parent(headers: &HeaderMap) -> Context {
    let mut values = headers.get_all("traceparent").iter();
    let Some(raw) = values.next().and_then(|v| v.to_str().ok()) else {
        return Context::new();
    };
    if values.next().is_some() || !crate::outbound_http::valid_traceparent(raw) {
        return Context::new();
    }
    // Pass only a validated v00 parent. No caller-supplied baggage or tracestate.
    let carrier = HashMap::from([("traceparent".to_owned(), raw.to_owned())]);
    TraceContextPropagator::new().extract_with_context(&Context::new(), &carrier)
}

// Only Laravel's matched template reaches this function, never the incoming URI.
pub(super) fn record_route(method: &str, route: &str) {
    if !route.is_empty() {
        let _ = ACTIVE.try_with(|a| {
            if a.route.get().is_none()
                && let Some((name, _)) = endpoint(method, route)
            {
                let span = a.context.span();
                span.update_name(name.clone());
                span.set_attribute(KeyValue::new(RPC, name.clone()));
                span.set_attribute(KeyValue::new("http.route", route.to_owned()));
                let _ = a.route.set((name, route.to_owned()));
            }
        });
    }
}

fn emit(
    logger: &SdkLogger,
    severity: Severity,
    name: &'static str,
    active: Option<&Active>,
    extra: impl FnOnce(&mut opentelemetry_sdk::logs::SdkLogRecord),
) {
    let mut row = logger.create_log_record();
    row.set_event_name(name);
    row.set_body(name.into());
    row.set_severity_number(severity);
    row.set_severity_text(severity.name());
    row.set_timestamp(std::time::SystemTime::now());
    if let Some(a) = active {
        row.add_attribute(REQUEST_ID, a.id.clone());
        let span = a.context.span();
        let sc = span.span_context();
        if sc.is_valid() {
            row.set_trace_context(sc.trace_id(), sc.span_id(), Some(sc.trace_flags()));
        }
        if let Some((rpc, route)) = a.route.get() {
            row.add_attribute(RPC, rpc.clone());
            row.add_attribute("http.route", route.clone());
        }
    }
    extra(&mut row);
    logger.emit(row);
}

struct Events(SdkLogger);

impl Layer<Registry> for Events {
    fn on_event(&self, event: &Event<'_>, _: tracing_subscriber::layer::Context<'_, Registry>) {
        let meta = event.metadata();
        let severity = match *meta.level() {
            Level::ERROR => Severity::Error,
            Level::WARN => Severity::Warn,
            _ => Severity::Info,
        };
        // Only static call-site metadata, even when a framework error carries a URL or SQL.
        let name = match (meta.target(), meta.name()) {
            ("wearbase::totp", "totp.rejected") => "totp.rejected",
            ("laravel::errors", _) => "framework.error",
            (_, code) if code.starts_with("wearbase.") => code,
            _ => "application.event",
        };
        let log = |a: Option<&Active>| {
            emit(&self.0, severity, name, a, |row| {
                if let Some(module) = meta.module_path() {
                    row.add_attribute("code.namespace", module);
                }
                if let Some(line) = meta.line() {
                    row.add_attribute("code.line.number", i64::from(line));
                }
            });
        };
        if ACTIVE.try_with(|a| log(Some(a))).is_err() {
            log(None);
        }
    }
}

pub(crate) fn client_span(
    upstream: &str,
    operation: &str,
    method: &str,
    attempt: usize,
) -> Option<Span> {
    ACTIVE
        .try_with(|a| {
            let tracer = a.tracer.as_ref()?;
            Some(
                tracer
                    .span_builder(format!("{upstream}.{operation}"))
                    .with_kind(SpanKind::Client)
                    .with_attributes([
                        KeyValue::new("wearbase.upstream", upstream.to_owned()),
                        KeyValue::new(METHOD, method.to_owned()),
                        KeyValue::new(REQUEST_ID, a.id.clone()),
                        KeyValue::new(
                            "wearbase.attempt",
                            i64::try_from(attempt).unwrap_or_default(),
                        ),
                    ])
                    .start_with_context(tracer, &a.context),
            )
        })
        .ok()
        .flatten()
}

pub(crate) fn finish_client(mut span: Span, code: Option<u16>, failed: bool) {
    if let Some(value) = code {
        span.set_attribute(KeyValue::new(STATUS, i64::from(value)));
    }
    if failed {
        span.set_status(Status::error("upstream request failed"));
    }
    span.end();
}

#[cfg(test)]
mod tests;

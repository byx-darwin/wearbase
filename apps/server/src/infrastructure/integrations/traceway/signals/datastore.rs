//! Project Laravel database spans into the current HTTP trace. Never format statement fields.

use std::sync::Arc;

use opentelemetry::{
    KeyValue,
    trace::{Span as _, SpanKind, Status, TraceContextExt as _, Tracer as _},
};
use opentelemetry_sdk::trace::Span;
use tracing::{
    Metadata,
    field::{Field, Visit},
    span::{Attributes, Id, Record},
};
use tracing_subscriber::{Layer, Registry, layer::Context};

use super::{ACTIVE, Active, REQUEST_ID};

pub(super) struct Datastore;

pub(super) fn enabled(meta: &Metadata<'_>) -> bool {
    meta.is_span()
        && matches!(
            (meta.target(), meta.name()),
            ("laravel::request", "request")
                | ("laravel::db", "db_query")
                | ("laravel::redis", "redis")
        )
}

// Root COMMIT runs in a spawned task. Laravel instruments it with the request
// span, but Tokio task locals do not cross the spawn boundary.
struct RequestTrace(Arc<Active>);

struct Command {
    span: Span,
    system: &'static str,
    operation: &'static str,
    failed: bool,
}

impl Command {
    fn start(parent: &Active, system: &'static str) -> Option<Self> {
        let tracer = parent.tracer.as_ref()?;
        let span = tracer
            .span_builder(system)
            .with_kind(SpanKind::Client)
            .with_attributes([
                KeyValue::new("db.system.name", system),
                KeyValue::new(REQUEST_ID, parent.id.clone()),
            ])
            .start_with_context(tracer, &parent.context);
        Some(Self {
            span,
            system,
            operation: "OTHER",
            failed: false,
        })
    }

    fn finish(mut self) {
        self.span
            .update_name(format!("{} {}", self.system, self.operation));
        self.span
            .set_attribute(KeyValue::new("db.operation.name", self.operation));
        if self.failed {
            self.span
                .set_attribute(KeyValue::new("error.type", "database_error"));
            self.span
                .set_status(Status::error("database operation failed"));
        }
        self.span.end();
    }
}

impl Visit for Command {
    fn record_str(&mut self, field: &Field, value: &str) {
        match field.name() {
            "otel.status_code" => self.failed |= value == "error",
            "db.operation.name" => self.operation = operation(self.system, value),
            _ => {}
        }
    }

    fn record_debug(&mut self, _: &Field, _: &dyn std::fmt::Debug) {}
}

// Both SQL's leading token and Redis command names can be chosen dynamically.
pub(in crate::infrastructure::integrations::traceway) fn operation(
    system: &str,
    name: &str,
) -> &'static str {
    let allowed: &[&'static str] = match system {
        "postgresql" => &[
            "SELECT",
            "INSERT",
            "UPDATE",
            "DELETE",
            "WITH",
            "BEGIN",
            "COMMIT",
            "ROLLBACK",
            "SAVEPOINT",
            "RELEASE",
            "SET",
            "SHOW",
            "CALL",
            "LOCK",
            "MERGE",
        ],
        "redis" => &[
            "GET", "GETDEL", "SET", "SETEX", "DEL", "EXISTS", "EXPIRE", "TTL", "INCR", "EVAL",
            "EVALSHA", "SCRIPT", "PIPELINE", "PING", "INFO",
        ],
        _ => &[],
    };
    allowed
        .iter()
        .copied()
        .find(|&op| op == name)
        .unwrap_or("OTHER")
}

impl Layer<Registry> for Datastore {
    fn on_new_span(&self, attrs: &Attributes<'_>, id: &Id, ctx: Context<'_, Registry>) {
        let Some(current) = ctx.span(id) else { return };
        let system = match attrs.metadata().target() {
            "laravel::request" => {
                let _ = ACTIVE.try_with(|a| {
                    if a.context.span().is_recording() {
                        current.extensions_mut().insert(RequestTrace(Arc::clone(a)));
                    }
                });
                return;
            }
            "laravel::db" => "postgresql",
            "laravel::redis" => "redis",
            _ => return,
        };
        let Some(parent) = current.scope().skip(1).find_map(|ancestor| {
            ancestor
                .extensions()
                .get::<RequestTrace>()
                .map(|p| Arc::clone(&p.0))
        }) else {
            return;
        };
        if let Some(mut command) = Command::start(&parent, system) {
            attrs.record(&mut command);
            current.extensions_mut().insert(command);
        }
    }

    fn on_record(&self, id: &Id, values: &Record<'_>, ctx: Context<'_, Registry>) {
        if let Some(span) = ctx.span(id)
            && let Some(command) = span.extensions_mut().get_mut::<Command>()
        {
            values.record(command);
        }
    }

    fn on_close(&self, id: Id, ctx: Context<'_, Registry>) {
        if let Some(command) = ctx
            .span(&id)
            .and_then(|span| span.extensions_mut().remove::<Command>())
        {
            command.finish();
        }
    }
}

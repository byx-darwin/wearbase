//! Traceway search is not a trust boundary. Only export this service's own schema.
use std::collections::{BTreeMap, BTreeSet};

use serde::Deserialize;
use serde_json::{Value, json};
use time::Duration;

use super::{
    BAD_DATA, ENV, MonitorLog, MonitorResult, MonitorSpan, Projection, Result, instant, valid_id,
    window,
};
use crate::integrations::traceway::signals::datastore;

const SCOPE: &str = env!("CARGO_PKG_NAME");
const REQUEST: &str = "request.id";
const STATUS: &str = "http.response.status_code";
const RPC: &str = "wearbase.rpc";

#[derive(Deserialize)]
struct Pagination {
    total: u64,
}
#[derive(Deserialize)]
struct Search<T> {
    data: Option<Vec<T>>,
    pagination: Pagination,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredLog {
    project_id: String,
    service_name: String,
    #[serde(default)]
    scope_name: String,
    timestamp: String,
    #[serde(default)]
    trace_id: String,
    #[serde(default)]
    span_id: String,
    #[serde(default)]
    severity_text: String,
    resource_attributes: Option<BTreeMap<String, String>>,
    log_attributes: Option<BTreeMap<String, String>>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredSpan {
    project_id: String,
    service_name: String,
    #[serde(default)]
    scope_name: String,
    trace_id: String,
    span_id: String,
    #[serde(default)]
    parent_span_id: String,
    name: String,
    start_time: String,
    duration: u64,
    span_kind: u32,
    #[serde(default)]
    http_status: String,
    #[serde(default)]
    status_code: u32,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Graph {
    spans: Vec<StoredSpan>,
    span_graph_status: GraphStatus,
}
#[derive(Deserialize)]
struct GraphStatus {
    state: String,
}
#[derive(Deserialize)]
struct Attributes {
    attributes: BTreeMap<String, String>,
}

pub(super) fn child(name: &str, pg: bool, redis: bool) -> Option<(&'static str, &'static str)> {
    if matches!(name, "feishu.user_info" | "wecom.user_info") {
        return Some(("http", "user_info"));
    }
    let (system, op) = name.split_once(' ')?;
    let kind = match system {
        "postgresql" if pg => "postgres",
        "redis" if redis => "redis",
        _ => return None,
    };
    let allowed = datastore::operation(system, op);
    (op == allowed).then_some((kind, allowed))
}

pub(super) fn allowed_event(event: &str) -> bool {
    matches!(
        event,
        "http.request.completed"
            | "totp.rejected"
            | "framework.error"
            | "application.event"
            | "wearbase.redis.unavailable"
            | "wearbase.enterprise.unavailable"
            | "wearbase.challenge.cleanup.failed"
            | "wearbase.agent.connected"
            | "wearbase.agent.disconnected"
            | "wearbase.metrics.disconnected"
            | "wearbase.notifications.disconnected"
            | "wearbase.agent.probe.completed"
            | "wearbase.incident.claim.failed"
            | "wearbase.incident.claim.timeout"
            | "wearbase.incident.cleanup.failed"
            | "wearbase.incident.cleanup.timeout"
            | "wearbase.incident.transitions.coalesced"
            | "wearbase.incident.persistence.unavailable"
            | "wearbase.audit.rejection.unavailable"
            | "wearbase.outbound.dns.worker.failed"
    )
}

fn matches(text: &str, filter: &str) -> bool {
    text.to_ascii_lowercase()
        .contains(&filter.to_ascii_lowercase())
}
fn number(s: &str) -> u32 {
    s.parse()
        .ok()
        .filter(|n| (100..600).contains(n))
        .unwrap_or_default()
}

fn matches_status(code: u32, filter: &str) -> bool {
    // The search API can omit the status even when it applied the filter.
    // Never present the submitted filter as a measurement.
    code == 0
        || filter.is_empty()
        || filter == format!("{}xx", code / 100)
        || number(filter) == code
}

fn module(event: &str) -> &'static str {
    match event {
        "http.request.completed" => "http",
        "totp.rejected"
        | "wearbase.enterprise.unavailable"
        | "wearbase.challenge.cleanup.failed" => "identity",
        "framework.error" => "framework",
        "wearbase.redis.unavailable" => "redis",
        "wearbase.audit.rejection.unavailable" => "audit",
        "wearbase.outbound.dns.worker.failed" => "outbound",
        "application.event" => "application",
        _ => "incident",
    }
}

impl Projection<'_> {
    fn belongs(&self, project: &str, service: &str, scope: &str) -> bool {
        project == self.reader.project
            && Some(service) == self.reader.filters.get("server_name").map(String::as_str)
            && scope == SCOPE
    }
    fn common(&self) -> BTreeMap<&'static str, Value> {
        let q = self.q;
        let limit = if q.limit == 0 { 25 } else { q.limit };
        BTreeMap::from([
            ("fromDate", json!(q.from)),
            ("toDate", json!(q.to)),
            ("serviceName", json!(self.reader.filters.get("server_name"))),
            ("traceId", json!(q.trace_id)),
            (
                "pagination",
                json!({"page":q.offset/limit+1,"pageSize":limit}),
            ),
        ])
    }
    fn page<T>(
        &self,
        response: Search<T>,
        out: &mut MonitorResult,
    ) -> impl Iterator<Item = T> + use<T> {
        let limit = if self.q.limit == 0 { 25 } else { self.q.limit };
        let end = (self.q.offset / limit + 1) * limit;
        if u64::from(end) < response.pagination.total {
            super::next_page(end, out);
        }
        let mut rows = response.data.unwrap_or_default();
        if rows.len() > limit as usize {
            out.truncated = true;
            rows.truncate(limit as usize);
        }
        rows.into_iter().skip((self.q.offset % limit) as usize)
    }
    pub(super) async fn logs(&self, out: &mut MonitorResult) -> Result<()> {
        let q = self.q;
        let mut body = self.common();
        let mut attrs =
            vec![json!({"scope":"resource","key":ENV,"value":self.reader.filters.get(ENV)})];
        for (key, val, contains) in [(REQUEST, &q.request_id, false), (RPC, &q.rpc, true)] {
            if !val.is_empty() {
                attrs.push(json!({"scope":"log","key":key,"value":val,"contains":contains}));
            }
        }
        body.insert("scopeName", SCOPE.into());
        body.insert(
            "minSeverity",
            match q.severity.as_str() {
                "ERROR" => 17,
                "WARN" => 13,
                "INFO" => 9,
                _ => 0,
            }
            .into(),
        );
        body.insert("attributeFilters", attrs.into());
        let res: Search<StoredLog> = self
            .reader
            .fetch_signal("/api/logs", Some(json!(body)), None)
            .await?;
        let bounds = window(q)?;
        for log in self.page(res, out) {
            if let Some(row) = self.log(log, bounds)? {
                out.logs.push(row);
            }
        }
        Ok(())
    }
    fn log(
        &self,
        log: StoredLog,
        (from, to): (time::OffsetDateTime, time::OffsetDateTime),
    ) -> Result<Option<MonitorLog>> {
        let q = self.q;
        let at = instant(&log.timestamp)?;
        if !self.belongs(&log.project_id, &log.service_name, &log.scope_name)
            || log.resource_attributes.as_ref().and_then(|m| m.get(ENV))
                != self.reader.filters.get(ENV)
            || at < from
            || at >= to
        {
            return Ok(None);
        }
        let attrs = log.log_attributes.unwrap_or_default();
        let attr = |k: &str| attrs.get(k).map_or("", String::as_str);
        let event = attr("event.name");
        let rpc = attr(RPC);
        let id = attr(REQUEST);
        if !allowed_event(event)
            || (!rpc.is_empty() && !self.catalog.0.contains_key(rpc))
            || (!id.is_empty() && !super::request_id(id))
            || (!q.request_id.is_empty() && q.request_id != id)
            || (!q.trace_id.is_empty() && q.trace_id != log.trace_id)
            || !matches!(log.severity_text.as_str(), "INFO" | "WARN" | "ERROR")
            || (!q.severity.is_empty() && q.severity != log.severity_text)
            || !matches(module(event), &q.module)
            || !matches(event, &q.event)
            || !matches(rpc, &q.rpc)
        {
            return Ok(None);
        }
        Ok(Some(MonitorLog {
            at: log.timestamp,
            event: event.into(),
            module: module(event).into(),
            severity: log.severity_text,
            trace_id: if valid_id(&log.trace_id, 32) {
                log.trace_id
            } else {
                String::new()
            },
            span_id: if valid_id(&log.span_id, 16) {
                log.span_id
            } else {
                String::new()
            },
            http_status: number(attr(STATUS)),
            request_id: id.into(),
            rpc: rpc.into(),
        }))
    }

    fn span_filter(&self, slow: bool) -> Value {
        let q = self.q;
        let mut body = self.common();
        let mut attributes = Vec::new();
        if !q.request_id.is_empty() {
            attributes.push(json!({"key":REQUEST,"value":q.request_id}));
        }
        if slow {
            let system = if q.kind == "postgres" {
                "postgresql"
            } else {
                "redis"
            };
            attributes.push(json!({"key":"db.system.name","value":system}));
            body.insert("orderBy", "duration".into());
            body.insert("name", q.operation.clone().into());
        } else {
            body.insert("name", q.rpc.clone().into());
            if !q.status.is_empty() {
                let key = if q.status.ends_with("xx") {
                    "wearbase.status_class"
                } else {
                    STATUS
                };
                attributes.push(json!({"key":key,"value":q.status}));
            }
        }
        body.insert("kind", if slow { 3 } else { 2 }.into());
        body.insert(
            "minDurationMs",
            q.min_duration_ms.unwrap_or_default().into(),
        );
        body.insert("attributeFilters", attributes.into());
        json!(body)
    }
    fn valid(&self, s: &StoredSpan) -> bool {
        self.belongs(&s.project_id, &s.service_name, &s.scope_name)
            && valid_id(&s.trace_id, 32)
            && valid_id(&s.span_id, 16)
            && (self.q.trace_id.is_empty() || self.q.trace_id == s.trace_id)
            && s.duration <= 3_600_000_000_000
    }
    fn project(&self, s: &StoredSpan) -> Option<MonitorSpan> {
        if !self.valid(s) {
            return None;
        }
        let (kind, op) = match s.span_kind {
            2 if self.catalog.0.contains_key(&s.name) => ("server", s.name.as_str()),
            3 if valid_id(&s.parent_span_id, 16) => child(&s.name, self.pg, self.redis)?,
            _ => return None,
        };
        let code = number(&s.http_status);
        let millis =
            Duration::nanoseconds(i64::try_from(s.duration).ok()?).as_seconds_f64() * 1000.;
        Some(MonitorSpan {
            trace_id: s.trace_id.clone(),
            span_id: s.span_id.clone(),
            name: s.name.clone(),
            kind: kind.into(),
            parent_span_id: if kind == "server" {
                String::new()
            } else {
                s.parent_span_id.clone()
            },
            operation: op.into(),
            at: s.start_time.clone(),
            duration_ms: Some(millis),
            http_status: code,
            rpc: if kind == "server" {
                s.name.clone()
            } else {
                String::new()
            },
            failed: s.status_code == 2 || code >= 500,
            ..Default::default()
        })
    }
    pub(super) async fn spans(&self, slow: bool, out: &mut MonitorResult) -> Result<()> {
        let (from, to) = window(self.q)?;
        let res: Search<StoredSpan> = self
            .reader
            .fetch_signal("/api/spans/search", Some(self.span_filter(slow)), None)
            .await?;
        for span in self.page(res, out) {
            let Some(row) = self.project(&span) else {
                continue;
            };
            let at = instant(&row.at)?;
            if at < from
                || at >= to
                || row.duration_ms < self.q.min_duration_ms
                || (slow
                    && (row.kind != self.q.kind || !matches(&row.operation, &self.q.operation)))
                || (!slow
                    && (row.kind != "server"
                        || !matches(&row.rpc, &self.q.rpc)
                        || !matches_status(row.http_status, &self.q.status)))
            {
                continue;
            }
            out.spans.push(row);
        }
        if slow {
            out.spans.sort_by(|a, b| {
                b.duration_ms
                    .partial_cmp(&a.duration_ms)
                    .unwrap_or(std::cmp::Ordering::Equal)
            });
        }
        Ok(())
    }
    pub(super) async fn graph(&self, out: &mut MonitorResult) -> Result<()> {
        let q = self.q;
        let path = format!("/api/spans/traces/{}", q.trace_id);
        let graph: Graph = self.reader.fetch_signal(&path, None, Some(&q.at)).await?;
        if graph.spans.len() > 500 {
            return Err(BAD_DATA);
        }
        let mut seen = BTreeSet::new();
        let mut spans = Vec::new();
        for s in graph.spans {
            if !self.valid(&s) {
                continue;
            }
            if !seen.insert(s.span_id.clone()) {
                return Err(BAD_DATA);
            }
            if let Some(row) = self.project(&s) {
                spans.push(row);
            }
        }
        let Some(root) = spans
            .iter()
            .find(|s| s.span_id == q.root_span_id && s.kind == "server")
        else {
            return Ok(());
        };
        let start = instant(&root.at)?;
        let offset = (instant(&q.at)? - start).as_seconds_f64() * 1000.;
        if offset < -1. || offset > root.duration_ms.unwrap_or_default() + 1. {
            return Ok(());
        }
        let attr_path = format!("{path}/spans/{}/attributes", q.root_span_id);
        let details: Attributes = self
            .reader
            .fetch_signal(&attr_path, None, Some(&root.at))
            .await?;
        let attrs = &details.attributes;
        let Some(id) = attrs.get(REQUEST).filter(|v| super::request_id(v)) else {
            return Err(BAD_DATA);
        };
        if attrs.get(RPC) != Some(&root.rpc) || (!q.request_id.is_empty() && q.request_id != *id) {
            return Ok(());
        }
        let mut root = root.clone();
        if let Some(status) = attrs.get(STATUS) {
            let code = number(status);
            if code == 0 || (root.http_status != 0 && root.http_status != code) {
                return Err(BAD_DATA);
            }
            root.http_status = code;
            root.failed |= code >= 500;
        }
        root.request_id.clone_from(id);
        root.offset_ms = Some(0.);
        out.spans.push(root.clone());
        for mut row in spans {
            if row.parent_span_id != root.span_id || row.kind == "server" {
                continue;
            }
            let offset = (instant(&row.at)? - start).as_seconds_f64() * 1000.;
            if offset < 0. || offset > root.duration_ms.unwrap_or_default() + 1. {
                continue;
            }
            row.offset_ms = Some(offset);
            row.rpc.clone_from(&root.rpc);
            row.request_id.clone_from(id);
            out.spans.push(row);
        }
        out.spans.get_mut(1..).ok_or(BAD_DATA)?.sort_by(|a, b| {
            a.offset_ms
                .partial_cmp(&b.offset_ms)
                .unwrap_or(std::cmp::Ordering::Equal)
        });
        if graph.span_graph_status.state != "complete" {
            out.state = "partial".into();
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use super::*;
    use crate::{
        integrations::traceway::{Catalog, Category, Reader},
        proto::admin::v1::MonitorQuery,
    };

    #[test]
    fn test_should_drop_foreign_or_sensitive_signal_fields() -> Result<()> {
        let reader = Reader {
            client: reqwest::Client::builder()
                .tls_backend_preconfigured(
                    crate::integrations::build_tls_config().map_err(|_| BAD_DATA)?,
                )
                .no_proxy()
                .build()
                .map_err(|_| BAD_DATA)?,
            project: "isolated".into(),
            isolated: true,
            slots: tokio::sync::Semaphore::new(1),
            url: reqwest::Url::parse("http://127.0.0.1").map_err(|_| BAD_DATA)?,
            token: secrecy::SecretString::default(),
            filters: BTreeMap::from([("server_name", SCOPE.into()), (ENV, "test".into())]),
        };
        let catalog = Catalog(Arc::new(BTreeMap::from([(
            "AuthService/GetSession".into(),
            Category::Admin,
        )])));
        let q = MonitorQuery {
            from: "2026-01-01T00:00:00Z".into(),
            to: "2026-01-01T00:01:00Z".into(),
            ..Default::default()
        };
        let projection = Projection {
            reader: &reader,
            catalog: &catalog,
            q: &q,
            pg: false,
            redis: false,
        };
        let log = |project: &str, env: &str| {
            let item = serde_json::from_value::<StoredLog>(json!({
                "projectId":project,"timestamp":q.from,"scopeName":SCOPE,"serviceName":SCOPE,
                "severityText":"WARN","body":"secret-sentinel","resourceAttributes":{(ENV):env},
                "logAttributes":{"event.name":"http.request.completed", (RPC):"AuthService/GetSession","statement":"secret-sentinel", (STATUS):"401"}
            })).map_err(|_|BAD_DATA)?;
            projection.log(item, window(&q)?)
        };
        assert!(log("other", "test")?.is_none());
        assert!(log("isolated", "other")?.is_none());
        let visible = log("isolated", "test")?.ok_or(BAD_DATA)?;
        assert_eq!(visible.http_status, 401);
        assert!(!format!("{visible:?}").contains("secret-sentinel"));
        let mut span = serde_json::from_value::<StoredSpan>(json!({
            "projectId":"isolated","scopeName":SCOPE,"serviceName":SCOPE,
            "spanId":"0123456789abcdef","traceId":"0123456789abcdef0123456789abcdef",
            "parentSpanId":"1123456789abcdef","spanKind":3,"duration":1_000_000,
            "startTime":q.from,"name":"postgresql SELECT"
        }))
        .map_err(|_| BAD_DATA)?;
        assert!(projection.project(&span).is_none());
        let authorized = Projection {
            pg: true,
            ..projection
        };
        assert_eq!(
            authorized.project(&span).ok_or(BAD_DATA)?.duration_ms,
            Some(1.)
        );
        span.service_name = "other".into();
        assert!(authorized.project(&span).is_none());
        Ok(())
    }
}

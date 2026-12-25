//! Bounded, read-only Traceway projections for the admin console.
pub(super) mod metrics;
mod signals;
#[cfg(test)]
mod tests;

use std::sync::Arc;

use secrecy::ExposeSecret;
use serde::de::DeserializeOwned;
use serde_json::Value;
use time::{Duration, OffsetDateTime, format_description::well_known::Rfc3339};

use super::{BAD_DATA, Catalog, INVALID, Reader, TIMEOUT};
use crate::proto::admin::v1::{MonitorLog, MonitorPoint, MonitorQuery, MonitorResult, MonitorSpan};

type Result<T> = std::result::Result<T, &'static str>;
const ENV: &str = "deployment.environment.name";
const DOWN: &str = "unavailable";
const MAX_OFFSET: u32 = 100_000;

fn instant(value: &str) -> Result<OffsetDateTime> {
    OffsetDateTime::parse(value, &Rfc3339).map_err(|_| BAD_DATA)
}
fn format(t: OffsetDateTime) -> Result<String> {
    t.format(&Rfc3339).map_err(|_| BAD_DATA)
}
fn valid_id(s: &str, n: usize) -> bool {
    s.len() == n
        && s.bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
        && s.bytes().any(|b| b != b'0')
}

fn request_id(s: &str) -> bool {
    valid_id(s, 32)
        || (s.len() == 36
            && [8, 13, 18, 23]
                .iter()
                .all(|i| s.as_bytes().get(*i) == Some(&b'-'))
            && valid_id(&s.replace('-', ""), 32))
}

fn window(q: &MonitorQuery) -> Result<(OffsetDateTime, OffsetDateTime)> {
    let a = instant(&q.from).map_err(|_| INVALID)?;
    let b = instant(&q.to).map_err(|_| INVALID)?;
    if !a.offset().is_utc()
        || !b.offset().is_utc()
        || a >= b
        || b - a > Duration::hours(1)
        || b > OffsetDateTime::now_utc() + Duration::minutes(1)
    {
        return Err(INVALID);
    }
    Ok((a, b))
}

fn validate(method: &str, q: &MonitorQuery) -> Result<()> {
    if q.limit > 50
        || q.offset > MAX_OFFSET
        || [&q.rpc, &q.event, &q.module, &q.operation]
            .iter()
            .any(|s| s.len() > 160 || s.chars().any(char::is_control))
        || !matches!(
            q.audience.as_str(),
            "" | "admin" | "all" | "business" | "miniapp" | "app" | "device" | "other"
        )
        || !matches!(q.severity.as_str(), "" | "INFO" | "WARN" | "ERROR")
        || q.min_duration_ms
            .is_some_and(|n| !n.is_finite() || !(0.0..=3_600_000.).contains(&n))
        || (method == "ListEndpoints" && !matches!(q.status.as_str(), "" | "4xx" | "5xx"))
        || (!q.status.is_empty()
            && !matches!(q.status.as_str(), "2xx" | "3xx" | "4xx" | "5xx")
            && !q
                .status
                .parse::<u32>()
                .is_ok_and(|c| (100..600).contains(&c)))
        || (!q.trace_id.is_empty() && !valid_id(&q.trace_id, 32))
        || (!q.request_id.is_empty() && !request_id(&q.request_id))
        || (matches!(method, "GetDependency" | "ListSlowOperations")
            && !matches!(q.kind.as_str(), "postgres" | "redis"))
    {
        return Err(INVALID);
    }
    if method == "GetTrace" {
        let at = instant(&q.at).map_err(|_| INVALID)?;
        if !q.from.is_empty() || !q.to.is_empty() {
            let (from, to) = window(q)?;
            if at < from || at >= to {
                return Err(INVALID);
            }
        }
        if !valid_id(&q.root_span_id, 16)
            || !valid_id(&q.trace_id, 32)
            || !at.offset().is_utc()
            || at > OffsetDateTime::now_utc() + Duration::minutes(1)
        {
            return Err(INVALID);
        }
    } else {
        window(q)?;
    }
    Ok(())
}

fn next_page(end: u32, out: &mut MonitorResult) {
    if end <= MAX_OFFSET {
        out.next_offset = end;
    } else {
        out.truncated = true;
    }
}

fn paginate<T>(rows: &mut Vec<T>, q: &MonitorQuery, out: &mut MonitorResult) {
    let count = rows.len();
    let limit = if q.limit == 0 { 25 } else { q.limit };
    let end = q.offset + limit;
    if count > end as usize {
        next_page(end, out);
    }
    rows.truncate(end as usize);
    rows.drain(..rows.len().min(q.offset as usize));
}

pub(crate) async fn admin_query(
    reader: Option<Arc<Reader>>,
    catalog: Catalog,
    method: &str,
    q: &MonitorQuery,
    pg: bool,
    redis: bool,
) -> Result<MonitorResult> {
    validate(method, q)?;
    if method == "GetEndpoint"
        && !q.rpc.is_empty()
        && !catalog
            .0
            .get(&q.rpc)
            .is_some_and(|category| q.audience.is_empty() || category.matches_audience(&q.audience))
    {
        return Err(INVALID);
    }
    let mut out = MonitorResult {
        from: q.from.clone(),
        to: q.to.clone(),
        state: "ok".into(),
        ..Default::default()
    };
    let Some(reader) = reader else {
        out.state = "not_configured".into();
        return Ok(out);
    };
    let reader = reader.as_ref();
    let access = Projection {
        reader,
        catalog: &catalog,
        q,
        pg,
        redis,
    };
    let read = async {
        match method {
            "GetOverview" | "ListEndpoints" | "GetEndpoint" | "GetDependency" => {
                access.metrics(method, &mut out).await?;
                if method == "ListEndpoints" {
                    let mut items = std::mem::take(&mut out.items);
                    items.retain(|row| row.count.is_some());
                    paginate(&mut items, q, &mut out);
                    out.items = items;
                }
            }
            "ListLogs" => access.logs(&mut out).await?,
            "ListTraces" | "GetTrace" | "ListSlowOperations" if !reader.isolated => {
                out.state = "not_configured".into();
            }
            "ListTraces" | "ListSlowOperations" => {
                access
                    .spans(method == "ListSlowOperations", &mut out)
                    .await?;
            }
            "GetTrace" => access.graph(&mut out).await?,
            _ => return Err(INVALID),
        }
        if out.truncated {
            out.state = "partial".into();
        }
        // Local ownership and field filters can empty an upstream page. The
        // client still needs to be able to navigate to either adjacent page.
        if out.state == "ok"
            && out.next_offset == 0
            && (q.offset == 0
                || !matches!(method, "ListTraces" | "ListLogs" | "ListSlowOperations"))
            && out.summary.is_none()
            && out.items.is_empty()
            && out.spans.is_empty()
            && out.logs.is_empty()
        {
            out.state = "no_data".into();
        }
        Ok(out)
    };
    tokio::time::timeout(TIMEOUT, read)
        .await
        .map_err(|_| DOWN)?
}

// Socket callers validate scope and catalog membership before projecting.
// Preserve their own reader budget and catalog pagination (including idle RPCs).
pub(super) async fn socket_metrics(
    reader: &Reader,
    catalog: &Catalog,
    method: &str,
    q: &MonitorQuery,
) -> Result<MonitorResult> {
    let mut out = MonitorResult {
        state: "ok".into(),
        ..Default::default()
    };
    Projection {
        reader,
        catalog,
        q,
        pg: false,
        redis: false,
    }
    .metrics(method, &mut out)
    .await?;
    if out.truncated {
        return Err(BAD_DATA);
    }
    if method == "ListEndpoints" && out.items.is_empty() && out.state == "ok" {
        out.state = "no_data".into();
    }
    Ok(out)
}

struct Projection<'a> {
    reader: &'a Reader,
    catalog: &'a Catalog,
    q: &'a MonitorQuery,
    pg: bool,
    redis: bool,
}
impl Reader {
    async fn fetch_signal<T: DeserializeOwned>(
        &self,
        path: &str,
        body: Option<Value>,
        at: Option<&str>,
    ) -> Result<T> {
        let _slot = self.slots.acquire().await.map_err(|_| DOWN)?;
        let mut url = self.url.clone();
        url.set_path(path);
        if let Some(at) = at {
            url.query_pairs_mut().append_pair("at", at);
        }
        let request = match body {
            Some(v) => self.client.post(url).json(&v),
            None => self.client.get(url),
        };
        let mut res = request
            .bearer_auth(self.token.expose_secret())
            .send()
            .await
            .map_err(|_| DOWN)?;
        match res.status().as_u16() {
            200 => {}
            404 => return Err("not_found"),
            _ => return Err(DOWN),
        }
        let mut data = Vec::new();
        while let Some(chunk) = res.chunk().await.map_err(|_| DOWN)? {
            if data.len().saturating_add(chunk.len()) > 1024 * 1024 {
                return Err(BAD_DATA);
            }
            data.extend_from_slice(&chunk);
        }
        serde_json::from_slice(&data).map_err(|_| BAD_DATA)
    }
}

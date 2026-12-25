//! Fixed, read-only whole-range queries. Never accept upstream expressions from the socket.

pub(super) mod admin;

use std::{collections::BTreeMap, sync::Arc};

use anyhow::{Result, ensure};
use secrecy::{ExposeSecret, SecretString};
use serde::Deserialize;
use serde_json::{Value, json};
use time::{OffsetDateTime, format_description::well_known::Rfc3339};

use super::{COUNT, Catalog, Category, LATENCY, RPC, SCOPE, TIMEOUT, Target, dependencies as dep};

const PAGE: usize = 25;
const INVALID: &str = "invalid_query";
const BAD_DATA: &str = "invalid_metrics";

pub(crate) struct Reader {
    client: reqwest::Client,
    project: String,
    isolated: bool,
    slots: tokio::sync::Semaphore,
    url: reqwest::Url,
    token: SecretString,
    filters: BTreeMap<&'static str, String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Query {
    pub(crate) request_id: String,
    scope: String,
    #[serde(default = "business")]
    audience: String,
    endpoint: Option<String>,
    window_minutes: Option<u16>,
    #[serde(default)]
    offset: usize,
}
fn business() -> String {
    "business".to_owned()
}

#[derive(Deserialize)]
struct Batch {
    results: Vec<Metric>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Metric {
    #[serde(default)]
    unit: String,
    name: String,
    series: BTreeMap<String, Vec<Point>>,
    #[serde(default)]
    truncated_groups: bool,
}
#[derive(Deserialize)]
struct Point {
    #[serde(default)]
    timestamp: String,
    value: f64,
}

impl Query {
    pub(crate) fn parse(frame: &mut Value) -> Result<Self, &'static str> {
        frame.as_object_mut().ok_or(INVALID)?.remove("kind");
        let has_page = frame.get("offset").is_some() || frame.get("endpoint").is_some();
        let query: Self = serde_json::from_value(frame.take()).map_err(|_| INVALID)?;
        if has_page && matches!(query.audience.as_str(), "postgres" | "redis") {
            return Err(INVALID);
        }
        ensure_id(&query.request_id)?;
        Ok(query)
    }

    pub(crate) fn error(id: &str, code: &str) -> Value {
        json!({"kind":"metrics_error","request_id":id,"code":code})
    }

    pub(crate) async fn run(self, reader: Option<Arc<Reader>>, catalog: Catalog) -> Value {
        let result = tokio::time::timeout(TIMEOUT, self.fetch(reader.as_deref(), &catalog)).await;
        match result {
            Ok(Ok(value)) => value,
            Ok(Err(code)) => Self::error(&self.request_id, code),
            Err(_) => Self::error(&self.request_id, "timeout"),
        }
    }

    fn includes(&self, c: Category) -> bool {
        c.matches_audience(&self.audience)
    }

    async fn fetch(
        &self,
        reader: Option<&Reader>,
        catalog: &Catalog,
    ) -> Result<Value, &'static str> {
        let minutes = self.window_minutes.unwrap_or(5);
        let dependency = matches!(self.audience.as_str(), "postgres" | "redis");
        if dependency && self.scope != "summary" {
            return Err(INVALID);
        }
        if !matches!(minutes, 5 | 15 | 60)
            || !matches!(
                self.audience.as_str(),
                "business"
                    | "admin"
                    | "all"
                    | "app"
                    | "miniapp"
                    | "device"
                    | "other"
                    | "postgres"
                    | "redis"
            )
        {
            return Err(INVALID);
        }
        let by = self.scope == "by_endpoint";
        if !by && self.offset != 0 {
            return Err(INVALID);
        }
        let names: Vec<Option<&str>> = match (self.scope.as_str(), self.endpoint.as_deref()) {
            ("summary", None) => vec![None],
            ("endpoint", Some(name)) if catalog.0.get(name).is_some_and(|c| self.includes(*c)) => {
                vec![Some(name)]
            }
            ("by_endpoint", None) => catalog
                .0
                .iter()
                .filter(|(_, c)| self.includes(**c))
                .map(|(name, _)| Some(name.as_str()))
                .collect(),
            _ => return Err(INVALID),
        };
        if self.offset > names.len() {
            return Err(INVALID);
        }
        let reader = reader.ok_or("not_configured")?;
        let now = OffsetDateTime::now_utc();
        let from = (now - time::Duration::minutes(i64::from(minutes)))
            .format(&Rfc3339)
            .map_err(|_| BAD_DATA)?;
        let to = now.format(&Rfc3339).map_err(|_| BAD_DATA)?;
        let queries = self.queries(reader, by);
        let batch = reader
            .batch(json!({"queries":queries,"from":from,"to":to,"wholeRange":true}))
            .await?;
        if dependency {
            let item = batch.dependency(&self.audience)?;
            return Ok(
                json!({"kind":"metrics_result","request_id":self.request_id,"source":"traceway",
                "audience":self.audience,"scope":self.scope,"window_minutes":minutes,"from":from,"to":to,
                "items":[item],"next_offset":null}),
            );
        }
        let data = batch.values(by)?;
        let mut items = Vec::new();
        for name in names.iter().skip(self.offset).take(PAGE) {
            let values = data
                .get(if by { name.unwrap_or_default() } else { "" })
                .copied()
                .unwrap_or_default();
            items.push(row(*name, values, minutes)?);
        }
        let end = self.offset + items.len();
        let output = json!({"kind":"metrics_result","request_id":self.request_id,"source":"traceway",
            "audience":self.audience,"scope":self.scope,"window_minutes":minutes,"from":from,"to":to,"items":items,
            "next_offset":(end<names.len()).then_some(end)});
        if output.to_string().len() > 16 * 1024 {
            return Err("result_too_large");
        }
        Ok(output)
    }

    fn queries(&self, reader: &Reader, by: bool) -> Vec<Value> {
        let mut filters = reader.filters.clone();
        if matches!(self.audience.as_str(), "postgres" | "redis") {
            filters.insert(dep::KIND, self.audience.clone());
            return DEPENDENCY
                .iter()
                .map(|(name, aggregation, group)| {
                    let mut tags = filters.clone();
                    if *group == "failed" {
                        tags.insert(dep::FAILURE, "yes".into());
                    }
                    json!({"name":name,"aggregation":aggregation,"tagFilters":tags,
                    "groupBy":if *group=="field"{dep::FIELD}else{""}})
                })
                .collect();
        }
        if self.audience != "all" {
            let key = if matches!(self.audience.as_str(), "business" | "admin") {
                SCOPE
            } else {
                "wearbase.category"
            };
            filters.insert(key, self.audience.clone());
        }
        if let Some(name) = &self.endpoint {
            filters.insert(RPC, name.clone());
        }
        MEASURES.iter().map(|(name,aggregation,class)|{
            let mut tags=filters.clone();
            if !class.is_empty(){tags.insert("wearbase.status_class",(*class).into());}
            json!({"name":name,"aggregation":aggregation,"tagFilters":tags,"groupBy":if by{RPC}else{""}})
        }).collect()
    }
}

impl Category {
    fn matches_audience(self, audience: &str) -> bool {
        audience == "all" || audience == self.scope() || audience == self.name()
    }
}

fn ensure_id(id: &str) -> Result<(), &'static str> {
    if (1..=64).contains(&id.len())
        && id
            .bytes()
            .all(|v| v.is_ascii_alphanumeric() || v == b'_' || v == b'-')
    {
        Ok(())
    } else {
        Err(INVALID)
    }
}

const MEASURES: [(&str, &str, &str); 6] = [
    (COUNT, "sum", ""),
    (COUNT, "sum", "4xx"),
    (COUNT, "sum", "5xx"),
    (LATENCY, "avg", ""),
    (LATENCY, "p95", ""),
    (LATENCY, "p99", ""),
];
const DEPENDENCY: [(&str, &str, &str); 6] = [
    (dep::COUNT, "sum", ""),
    (dep::COUNT, "sum", "failed"),
    (dep::LATENCY, "avg", ""),
    (dep::LATENCY, "p95", ""),
    (dep::LATENCY, "p99", ""),
    (dep::STAT, "avg", "field"),
];

impl Batch {
    fn dependency(&self, kind: &str) -> Result<Value, &'static str> {
        let [total, failed, avg, p95, p99, stats] = self.results.as_slice() else {
            return Err(BAD_DATA);
        };
        if self
            .results
            .iter()
            .zip(DEPENDENCY)
            .any(|(m, (name, _, _))| m.truncated_groups || m.name != name)
        {
            return Err(BAD_DATA);
        }
        let get = |entry: &Metric| -> Result<Option<f64>, &'static str> {
            if entry.series.len() > 1 {
                return Err(BAD_DATA);
            }
            entry.series.values().next().map(|v| point(v)).transpose()
        };
        let fields = stats
            .series
            .iter()
            .map(|(key, vals)| Ok((key.clone(), point(vals)?)))
            .collect::<Result<BTreeMap<_, _>, &'static str>>()?;
        let sample = admin::metrics::dependency(
            [
                get(total)?,
                get(failed)?,
                None,
                get(avg)?,
                get(p95)?,
                get(p99)?,
                None,
            ],
            &fields,
            kind,
        )?;
        if sample.count == Some(0.) && !fields.is_empty()
            || sample.count != Some(0.)
                && [sample.avg_ms, sample.p95_ms, sample.p99_ms].contains(&None)
        {
            return Err(BAD_DATA);
        }
        let mut output = json!({"probes":sample.count, "failures":sample.failures,
            "error_rate_pct":sample.failure_rate_pct,
            "avg_ms":sample.avg_ms, "p95_ms":sample.p95_ms, "p99_ms":sample.p99_ms,
            "connections_avg":sample.connections,"cache_hit_pct":sample.cache_hit_pct});
        let fields = if kind == "postgres" {
            [
                ("commits_per_second", sample.commits_per_sec),
                ("rollbacks_per_second", sample.rollbacks_per_sec),
                ("deadlocks_per_second", sample.deadlocks_per_sec),
            ]
        } else {
            [
                ("commands_per_second", sample.commands_per_sec),
                ("evictions_per_second", sample.evictions_per_sec),
                ("memory_bytes_avg", sample.memory_bytes),
            ]
        };
        for (field, value) in fields {
            output
                .as_object_mut()
                .ok_or(BAD_DATA)?
                .insert(field.into(), json!(value));
        }
        Ok(output)
    }
}

fn point(points: &[Point]) -> Result<f64, &'static str> {
    match points {
        [p] if p.value.is_finite() && p.value >= 0. => Ok(p.value),
        _ => Err(BAD_DATA),
    }
}

type Values = [Option<f64>; 6];
impl Batch {
    fn values(&self, by: bool) -> Result<BTreeMap<String, Values>, &'static str> {
        if self.results.len() != MEASURES.len() {
            return Err(BAD_DATA);
        }
        let mut data = BTreeMap::<String, Values>::new();
        for (i, (entry, (name, _, _))) in self.results.iter().zip(MEASURES).enumerate() {
            if entry.truncated_groups || entry.name != name || (!by && entry.series.len() > 1) {
                return Err(BAD_DATA);
            }
            for (key, points) in &entry.series {
                let name = if by { key.clone() } else { String::new() };
                *data.entry(name).or_default().get_mut(i).ok_or(BAD_DATA)? = Some(point(points)?);
            }
        }
        Ok(data)
    }
}

fn row(
    name: Option<&str>,
    [count, c4, c5, avg, p95, p99]: Values,
    minutes: u16,
) -> Result<Value, &'static str> {
    let sample = admin::metrics::http_point(
        [count, c4, c5, avg, p95, p99, None],
        f64::from(minutes) * 60.,
    )?;
    let requests = sample.count.unwrap_or_default();
    if requests > 0. && [sample.avg_ms, sample.p95_ms, sample.p99_ms].contains(&None) {
        return Err(BAD_DATA);
    }
    let mut item = json!({"requests":requests,"qps":sample.qps,
        "errors_4xx":sample.client_errors,"errors_5xx":sample.server_errors,
        "client_error_pct":(requests>0.).then(||100.*sample.client_errors.unwrap_or_default()/requests),
        "error_rate_pct":sample.error_rate_pct,"avg_ms":sample.avg_ms,
        "p95_ms":sample.p95_ms,"p99_ms":sample.p99_ms});
    if let Some(name) = name {
        item.as_object_mut()
            .ok_or(BAD_DATA)?
            .insert("endpoint".into(), name.into());
    }
    Ok(item)
}

impl Reader {
    /// Share the pinned client and credentials, but never the Agent request budget.
    pub(crate) fn for_admin(&self) -> Self {
        Self {
            client: self.client.clone(),
            project: self.project.clone(),
            isolated: self.isolated,
            slots: tokio::sync::Semaphore::new(8),
            url: self.url.clone(),
            token: self.token.clone(),
            filters: self.filters.clone(),
        }
    }

    pub(super) fn new(
        target: &Target,
        project: &str,
        token: SecretString,
        isolated: bool,
    ) -> Result<Self> {
        ensure!(
            (1..=64).contains(&project.len())
                && project
                    .bytes()
                    .all(|v| v.is_ascii_alphanumeric() || v == b'-'),
            "invalid Traceway project ID"
        );
        let mut url = target.base.join("/api/metrics/query")?;
        url.query_pairs_mut().append_pair("projectId", project);
        let client = reqwest::Client::builder()
            .tls_backend_preconfigured(crate::integrations::build_tls_config()?)
            .dns_resolver(target.dns.clone())
            .no_proxy()
            .retry(reqwest::retry::never())
            .redirect(reqwest::redirect::Policy::none())
            .build()?;
        let filters = BTreeMap::from([
            ("server_name", target.service.clone()),
            ("deployment.environment.name", target.environment.clone()),
            ("wearbase.source", "wearbase".to_owned()),
        ]);
        Ok(Self {
            client,
            project: project.to_owned(),
            isolated,
            slots: tokio::sync::Semaphore::new(8),
            url,
            token,
            filters,
        })
    }

    async fn batch(&self, body: Value) -> Result<Batch, &'static str> {
        let mut reply = self
            .client
            .post(self.url.clone())
            .bearer_auth(self.token.expose_secret())
            .json(&body)
            .send()
            .await
            .map_err(|_| "unavailable")?;
        match reply.status().as_u16() {
            200 => {}
            401 | 403 => return Err("access_denied"),
            _ => return Err("unavailable"),
        }
        let mut data = Vec::new();
        while let Some(chunk) = reply.chunk().await.map_err(|_| "unavailable")? {
            if data.len() + chunk.len() > 256 * 1024 {
                return Err(BAD_DATA);
            }
            data.extend_from_slice(&chunk);
        }
        serde_json::from_slice(&data).map_err(|_| BAD_DATA)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn should_report_nulls_for_empty_windows_and_reject_partial_metrics() {
        let empty = row(None, [None; 6], 15).ok();
        assert_eq!(
            empty.as_ref().and_then(|r| r.get("error_rate_pct")),
            Some(&Value::Null)
        );
        let values = [10., 2., 1., 0.01, 0.02, 0.04].map(Some);
        let item = row(None, values, 5).ok();
        for (key, v) in [
            ("avg_ms", 10.),
            ("p95_ms", 20.),
            ("p99_ms", 40.),
            ("error_rate_pct", 10.),
            ("client_error_pct", 20.),
        ] {
            assert_eq!(
                item.as_ref()
                    .and_then(|r| r.get(key))
                    .and_then(Value::as_f64),
                Some(v)
            );
        }
        for invalid in [
            [10., 9., 2., 0.01, 0.02, 0.04],
            [1., 0., 0., 0.01, 0.02, 0.01],
        ] {
            assert!(row(None, invalid.map(Some), 5).is_err());
        }
        assert!(row(None, [Some(1.), None, None, None, None, None], 5).is_err());
    }
}

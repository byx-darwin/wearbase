//! Full-window distribution queries are independent of the minute trend.
use std::{collections::BTreeMap, time::Duration as StdDuration};

use serde_json::{Value, json};
use time::{Duration, OffsetDateTime};

use super::{
    super::{Batch, COUNT, DEPENDENCY, LATENCY, MEASURES, Query, dep, point},
    BAD_DATA, MonitorPoint, MonitorResult, Projection, Result, format, instant, window,
};

const PARTIAL: &str = "partial";
const RECOVERY_TIMEOUT: StdDuration = StdDuration::from_secs(1);
type Measures = [Option<f64>; 7];
type Buckets = BTreeMap<String, Bucket>;

fn latency_point([_, _, _, avg, p95, p99, p50]: Measures) -> Result<MonitorPoint> {
    if [avg, p50, p95, p99]
        .iter()
        .flatten()
        .any(|v| !(v * 1000.).is_finite() || *v < 0.)
        || p95.zip(p99).is_some_and(|(x, y)| x > y)
        || p50.zip(p95.or(p99)).is_some_and(|(x, y)| x > y)
    {
        return Err(BAD_DATA);
    }
    let ms = |n: Option<f64>| n.map(|s| s * 1000.);
    Ok(MonitorPoint {
        avg_ms: ms(avg),
        p50_ms: ms(p50),
        p95_ms: ms(p95),
        p99_ms: ms(p99),
        ..Default::default()
    })
}

pub(in super::super) fn http_point(values: Measures, seconds: f64) -> Result<MonitorPoint> {
    let [count, c4, c5, ..] = values;
    let count = count.unwrap_or_default();
    let c4 = c4.unwrap_or_default();
    let c5 = c5.unwrap_or_default();
    if !seconds.is_finite()
        || seconds <= 0.
        || c4 + c5 > count
        || [count, c4, c5]
            .into_iter()
            .any(|n| n.fract() != 0. || !(0.0..=9_007_199_254_740_991.).contains(&n))
        || (count == 0. && values[3..].iter().any(Option::is_some))
    {
        return Err(BAD_DATA);
    }
    Ok(MonitorPoint {
        count: Some(count),
        client_errors: Some(c4),
        server_errors: Some(c5),
        qps: Some(count / seconds),
        error_rate_pct: (count > 0.).then(|| 100. * c5 / count),
        ..latency_point(values)?
    })
}

fn dependency(values: Measures, stats: &BTreeMap<String, f64>, kind: &str) -> Result<MonitorPoint> {
    let row = http_point(values, 1.)?;
    if row.count == Some(0.) && !stats.is_empty() {
        return Err(BAD_DATA);
    }
    Ok(dependency_point(row, stats, kind))
}

fn dependency_point(
    mut row: MonitorPoint,
    stats: &BTreeMap<String, f64>,
    kind: &str,
) -> MonitorPoint {
    row.failures = row.client_errors.take();
    row.failure_rate_pct = row
        .failures
        .zip(row.count)
        .and_then(|(n, total)| (total > 0.).then(|| 100. * n / total));
    row.qps = None;
    row.server_errors = None;
    row.error_rate_pct = None;
    let stat = |key: &str| stats.get(key).copied();
    row.connections = stat("connections");
    let pg = kind == "postgres";
    let hits = stat(if pg { "cache_hits" } else { "hits" });
    let misses = stat(if pg { "disk_reads" } else { "misses" });
    row.cache_hit_pct = hits
        .zip(misses)
        .and_then(|(h, m)| (h + m > 0.).then(|| 100. * (h / (h + m))));
    if pg {
        row.commits_per_sec = stat("commits");
        row.rollbacks_per_sec = stat("rollbacks");
        row.deadlocks_per_sec = stat("deadlocks");
    } else {
        row.memory_bytes = stat("memory_bytes");
        row.commands_per_sec = stat("commands");
        row.evictions_per_sec = stat("evictions");
    }
    row
}

fn clear_latency(row: &mut MonitorPoint) {
    row.avg_ms = None;
    row.p50_ms = None;
    row.p95_ms = None;
    row.p99_ms = None;
}

fn incomplete(row: &MonitorPoint, dep: bool) -> bool {
    row.count.is_none()
        || (row.count != Some(0.)
            && (row.avg_ms.is_none()
                || row.p95_ms.is_none()
                || row.p99_ms.is_none()
                || (!dep && row.p50_ms.is_none())))
}

// Traceway filters counters by sample time but stores histograms at the
// start of a minute. A clipped first minute can therefore have only counts,
// and either the count or the histogram can arrive first in the last tick.
fn clipped_probe(
    row: &MonitorPoint,
    t: OffsetDateTime,
    from: OffsetDateTime,
    to: OffsetDateTime,
) -> bool {
    let timings = [row.avg_ms, row.p95_ms, row.p99_ms];
    let counts_only = timings.iter().all(Option::is_none);
    if t < from {
        return row.count.is_some_and(|n| n > 0.) && counts_only;
    }
    (to - t).as_seconds_f64() < dep::PROBE_INTERVAL.as_secs_f64()
        && ((row.count.is_none() && timings.iter().all(Option::is_some))
            || (row.count == Some(1.) && counts_only))
}

#[derive(Default)]
struct Bucket {
    values: Measures,
    stats: BTreeMap<String, f64>,
    latency_samples: Option<f64>,
}

impl Bucket {
    fn checked_http(&self, seconds: f64) -> Result<MonitorPoint> {
        let mut row = http_point(self.values, seconds)?;
        if row.count == Some(0.) && self.latency_samples.is_some_and(|n| n > 0.) {
            return Err(BAD_DATA);
        }
        if row.count != self.latency_samples {
            clear_latency(&mut row);
        }
        Ok(row)
    }

    fn project(&self, kind: Option<&str>, seconds: f64) -> Result<MonitorPoint> {
        match kind {
            Some(name) => dependency(self.values, &self.stats, name),
            None => self.checked_http(seconds),
        }
    }

    fn sparse_point(&self, kind: Option<&str>, seconds: f64) -> Result<MonitorPoint> {
        // Traceway can bucket histograms and counters on opposite sides of a
        // minute boundary. Keep the original times and leave missing counts
        // and rates unset. An explicit zero or conflicting errors stay invalid.
        if self.values[0].is_none() && self.values[1..3].iter().flatten().all(|n| *n == 0.) {
            let latency = latency_point(self.values)?;
            return Ok(match kind {
                Some(name) => dependency_point(latency, &self.stats, name),
                None => latency,
            });
        }
        self.project(kind, seconds)
    }

    fn append_trend(
        &self,
        series: BTreeMap<String, Self>,
        kind: Option<&str>,
        from: OffsetDateTime,
        to: OffsetDateTime,
        probe_coverage: bool,
        out: &mut MonitorResult,
    ) -> Result<()> {
        let dep = kind.is_some();
        let mut totals = [0.; 3];
        let mut last = None;
        for (key, b) in series {
            let t = instant(&key)?;
            if t >= to || t + Duration::minutes(1) <= from {
                continue;
            }
            let mut row = b.sparse_point(kind, interval(t, from, to)?)?;
            if incomplete(&row, dep) && !(probe_coverage && clipped_probe(&row, t, from, to)) {
                out.state = PARTIAL.into();
            }
            row.at = format(t.max(from))?;
            for (sum, value) in totals.iter_mut().zip(b.values) {
                *sum += value.unwrap_or_default();
            }
            // Probes run every ten seconds. Unlike HTTP traffic, an entire
            // missing probe minute cannot be interpreted as an idle period.
            if row.count.is_some_and(|n| n > 0.) {
                if dep
                    && last.map_or(t - from >= Duration::minutes(1), |prev| {
                        t - prev > Duration::minutes(1)
                    })
                {
                    out.state = PARTIAL.into();
                }
                last = Some(t);
            }
            out.series.push(row);
        }
        if !self.matches_totals(totals) || last.is_none() {
            out.state = PARTIAL.into();
        }
        if dep && last.is_some_and(|t| to - t >= Duration::minutes(2)) {
            out.state = "stale".into();
        }
        Ok(())
    }

    fn matches_totals(&self, totals: [f64; 3]) -> bool {
        // http_point bounds each count to exactly representable nonnegative
        // integers. Slot two also carries failed probes for dependency metrics.
        totals
            .into_iter()
            .zip(self.values)
            .all(|(sum, value)| (sum - value.unwrap_or_default()).abs() < 1.0)
    }
}

impl Batch {
    // Match histograms by RPC or timestamp, never by position. A missing
    // sample count cannot establish coverage even when all quantiles exist.
    fn http_buckets(mut self, by: bool, series: bool) -> Result<Buckets> {
        let samples = self.results.pop().ok_or(BAD_DATA)?;
        if samples.name != LATENCY
            || samples.truncated_groups
            || (!samples.series.is_empty() && samples.unit != "count")
            || (!by && samples.series.len() > 1)
        {
            return Err(BAD_DATA);
        }
        let mut rows = self.admin_buckets(false, by, series)?;
        for (label, points) in samples.series {
            if !series && points.len() != 1 {
                return Err(BAD_DATA);
            }
            for p in points {
                let key = if by {
                    label.clone()
                } else if series {
                    format(instant(&p.timestamp)?)?
                } else {
                    String::new()
                };
                let n = point(std::slice::from_ref(&p))?;
                // A grouped histogram can arrive before any counter or quantile.
                let row = if by {
                    rows.entry(key).or_default()
                } else {
                    rows.get_mut(&key).ok_or(BAD_DATA)?
                };
                if n.fract() != 0. || row.latency_samples.replace(n).is_some() {
                    return Err(BAD_DATA);
                }
            }
        }
        Ok(rows)
    }

    fn verified_http(self, series: bool) -> Result<Buckets> {
        let rows = self.http_buckets(false, series)?;
        for row in rows.values() {
            if row.values[0].is_none() || incomplete(&row.checked_http(1.)?, false) {
                return Err(BAD_DATA);
            }
        }
        Ok(rows)
    }

    fn window_buckets(self, dep: bool, series: bool) -> Result<Buckets> {
        if dep {
            self.admin_buckets(true, false, series)
        } else {
            self.http_buckets(false, series)
        }
    }

    fn admin_buckets(&self, dep: bool, by: bool, series: bool) -> Result<BTreeMap<String, Bucket>> {
        let names: Vec<_> = if dep {
            DEPENDENCY.to_vec()
        } else {
            MEASURES.into_iter().chain([(LATENCY, "p50", "")]).collect()
        };
        if self.results.len() != names.len() {
            return Err(BAD_DATA);
        }
        let mut rows = BTreeMap::<String, Bucket>::new();
        for (idx, (metric, (name, _, group))) in self.results.iter().zip(names).enumerate() {
            let field = dep && group == "field";
            if metric.name != name
                || metric.truncated_groups
                || (!field && !by && metric.series.len() > 1)
                || (!metric.series.is_empty()
                    && match name {
                        COUNT => metric.unit != "{request}",
                        LATENCY | dep::LATENCY => metric.unit != "s",
                        _ => !metric.unit.is_empty(),
                    })
            {
                return Err(BAD_DATA);
            }
            for (label, points) in &metric.series {
                if !series && points.len() != 1 {
                    return Err(BAD_DATA);
                }
                for p in points {
                    let value = point(std::slice::from_ref(p))?;
                    let key = if by {
                        label.clone()
                    } else if series {
                        let at = instant(&p.timestamp)?;
                        if !at.offset().is_utc() || at.second() != 0 || at.nanosecond() != 0 {
                            return Err(BAD_DATA);
                        }
                        format(at)?
                    } else {
                        String::new()
                    };
                    let bucket = rows.entry(key).or_default();
                    let duplicate = if field {
                        bucket.stats.insert(label.clone(), value)
                    } else {
                        let idx = if dep && idx >= 2 { idx + 1 } else { idx };
                        bucket.values.get_mut(idx).ok_or(BAD_DATA)?.replace(value)
                    };
                    if duplicate.is_some() {
                        return Err(BAD_DATA);
                    }
                }
            }
        }
        Ok(rows)
    }
}

// HTTP has no fixed sampling period. Only try to recover a counter-only
// first minute. Interior gaps and partial distributions remain visible.
fn clipped_http_start<'a>(
    series: &'a Buckets,
    from: OffsetDateTime,
    whole: &Bucket,
) -> Result<Option<&'a str>> {
    if whole.values[3..].iter().any(Option::is_none)
        && (series.len() != 1 || whole.values[3..].iter().any(Option::is_some))
    {
        return Ok(None);
    }
    let Some((start, first)) = series.first_key_value() else {
        return Ok(None);
    };
    let t = instant(start)?;
    if t >= from
        || t + Duration::minutes(1) <= from
        || !first.values[0].is_some_and(|n| n > 0.)
        || first.values[3..].iter().any(Option::is_some)
    {
        return Ok(None);
    }
    for row in series.values().skip(1) {
        if incomplete(&row.sparse_point(None, 60.)?, false) {
            return Ok(None);
        }
    }
    Ok(Some(start))
}

fn add_latency_measure(measures: &mut Vec<Value>, aggregation: &str) -> Result<()> {
    let mut measure = measures.get(3).ok_or(BAD_DATA)?.clone();
    *measure.get_mut("aggregation").ok_or(BAD_DATA)? = aggregation.into();
    measures.push(measure);
    Ok(())
}

// Leave headroom inside the shared read deadline for returning the original
// partial result if an optional read is slow.
fn can_recover(started: tokio::time::Instant) -> bool {
    super::TIMEOUT.saturating_sub(started.elapsed())
        > RECOVERY_TIMEOUT + StdDuration::from_millis(100)
}

fn interval(t: OffsetDateTime, from: OffsetDateTime, to: OffsetDateTime) -> Result<f64> {
    let seconds = ((t + Duration::minutes(1)).min(to) - t.max(from)).as_seconds_f64();
    if seconds <= 0. {
        return Err(BAD_DATA);
    }
    Ok(seconds)
}

// Traceway includes the upper bound. Keep a histogram stamped at the
// start of the next minute out of both the distribution and the trend.
fn metric_end(from: OffsetDateTime, to: OffsetDateTime, raw: &str) -> Result<String> {
    if to.second() == 0 && to.nanosecond() == 0 && to - from > Duration::MICROSECOND {
        format(to - Duration::MICROSECOND)
    } else {
        Ok(raw.to_owned())
    }
}

impl Projection<'_> {
    // A small change in probe phase can move one tick just before the
    // window. Verify it separately, never add it to the returned aggregates.
    async fn probe_coverage(
        &self,
        series: &Buckets,
        from: OffsetDateTime,
        to: OffsetDateTime,
        count: f64,
        measure: &Value,
        started: tokio::time::Instant,
    ) -> Result<bool> {
        let period = dep::PROBE_INTERVAL.as_secs_f64();
        let expected = ((to - from).as_seconds_f64() / period).floor();
        // A burst in another minute must not hide missed probes. Include
        // absent buckets, even when the gap lies at a clipped edge.
        let mut minute = from
            .replace_second(0)
            .and_then(|t| t.replace_nanosecond(0))
            .map_err(|_| BAD_DATA)?;
        while minute < to {
            let required = (interval(minute, from, to)? / period).floor();
            let actual = series
                .get(&format(minute)?)
                .and_then(|b| b.values[0])
                .unwrap_or_default();
            if actual < required {
                return Ok(false);
            }
            minute += Duration::minutes(1);
        }
        if count >= expected {
            return Ok(true);
        }
        // Counts have already been validated as non-negative integers.
        if expected - count > 1. || !can_recover(started) {
            return Ok(false);
        }
        let Some((key, first)) = series.first_key_value() else {
            return Ok(false);
        };
        if instant(key)? >= from
            || first.values[0].is_none()
            || first.values[3..].iter().any(Option::is_some)
        {
            return Ok(false);
        }
        // Both clipped edges and every full minute must account for all
        // complete probe intervals. Never offset an interior loss with a burst.
        for (key, bucket) in series {
            let Ok(seconds) = interval(instant(key)?, from, to) else {
                return Ok(false);
            };
            if bucket.values[0] != Some((seconds / period).floor()) {
                return Ok(false);
            }
        }
        let Some(start) = from.checked_sub(Duration::SECOND) else {
            return Ok(false);
        };
        let prefix = format(start)?;
        let end = format(from - Duration::MICROSECOND)?;
        let check = self.fetch_metrics(&prefix, &end, std::slice::from_ref(measure), true);
        let Ok(Ok(batch)) = tokio::time::timeout(RECOVERY_TIMEOUT, check).await else {
            return Ok(false);
        };
        let [metric] = batch.results.as_slice() else {
            return Ok(false);
        };
        let Some(points) = metric.series.get("__all__") else {
            return Ok(false);
        };
        Ok(metric.name == dep::COUNT
            && !metric.truncated_groups
            && metric.unit.is_empty()
            && metric.series.len() == 1
            && point(points) == Ok(1.)
            && points
                .first()
                .is_some_and(|p| instant(&p.timestamp) == Ok(start)))
    }

    async fn fetch_metrics(
        &self,
        from: &str,
        to: &str,
        measures: &[Value],
        whole: bool,
    ) -> Result<Batch> {
        let _slot = self.reader.slots.acquire().await.map_err(|_| super::DOWN)?;
        self.reader.batch(json!({
            "from": from, "to": to, "queries": measures, "wholeRange": whole, "intervalMinutes": 1
        })).await
    }

    async fn recover_http(
        &self,
        start: &str,
        upper: &str,
        measures: &[Value],
        whole: &Bucket,
        series: &Buckets,
    ) -> Result<(Bucket, Buckets)> {
        let trend = self
            .fetch_metrics(start, upper, measures, false)
            .await?
            .verified_http(true)?;
        if trend.len() != series.len()
            || series.iter().any(|(key, old)| {
                trend
                    .get(key)
                    .is_none_or(|new| new.values[..3] != old.values[..3])
            })
        {
            return Err(BAD_DATA);
        }
        let full = self
            .fetch_metrics(start, upper, measures, true)
            .await?
            .verified_http(false)?
            .remove("")
            .ok_or(BAD_DATA)?;
        if full.values[..3] != whole.values[..3] {
            return Err(BAD_DATA);
        }
        Ok((full, trend))
    }

    async fn recover_ranking(
        &self,
        items: &mut [MonitorPoint],
        measures: &[Value],
        upper: &str,
        from: OffsetDateTime,
        seconds: f64,
    ) -> Result<()> {
        let start = from
            .replace_second(0)
            .and_then(|t| t.replace_nanosecond(0))
            .map_err(|_| BAD_DATA)?;
        // Without an original count, a wider window cannot prove membership.
        let recoverable = |row: &MonitorPoint| row.count.is_some() && incomplete(row, false);
        if start == from || !items.iter().any(recoverable) {
            return Ok(());
        }
        // A single grouped read precedes sorting and pagination. If it fails,
        // rank_items keeps the original rows and flags the missing measurements.
        let start = format(start)?;
        let read = async {
            self.fetch_metrics(&start, upper, measures, true)
                .await?
                .http_buckets(true, false)
        };
        let Ok(Ok(wider)) = tokio::time::timeout(RECOVERY_TIMEOUT, read).await else {
            return Ok(());
        };
        for row in items {
            if recoverable(row)
                && let Some(bucket) = wider.get(&row.rpc)
                && let Ok(candidate) = bucket.checked_http(seconds)
                && !incomplete(&candidate, false)
                && candidate.count == row.count
                && candidate.client_errors == row.client_errors
                && candidate.server_errors == row.server_errors
            {
                row.avg_ms = candidate.avg_ms;
                row.p50_ms = candidate.p50_ms;
                row.p95_ms = candidate.p95_ms;
                row.p99_ms = candidate.p99_ms;
            }
        }
        Ok(())
    }

    fn ranking_items(
        &self,
        query: &Query,
        rows: Buckets,
        seconds: f64,
        out: &mut MonitorResult,
    ) -> Result<Vec<MonitorPoint>> {
        let q = self.q;
        let mut items = Vec::new();
        for (name, bucket) in rows {
            let Some(cat) = self.catalog.0.get(&name) else {
                out.state = PARTIAL.into();
                continue;
            };
            if !query.includes(*cat)
                || !name
                    .to_ascii_lowercase()
                    .contains(&q.rpc.to_ascii_lowercase())
            {
                continue;
            }
            // Keep missing counts distinct from idle RPCs until both transports
            // can exclude them without changing their respective page cursors.
            let mut row = bucket.sparse_point(None, seconds)?;
            if row.count == Some(0.)
                || q.status == "4xx" && row.client_errors == Some(0.)
                || q.status == "5xx" && row.server_errors == Some(0.)
            {
                continue;
            }
            row.rpc = name;
            row.audience = cat.name().into();
            items.push(row);
        }
        Ok(items)
    }

    fn rank_items(mut items: Vec<MonitorPoint>, out: &mut MonitorResult) {
        if items.iter().any(|row| incomplete(row, false)) {
            out.state = PARTIAL.into();
        }
        items.sort_by(|a, b| {
            b.p95_ms
                .partial_cmp(&a.p95_ms)
                .unwrap_or(std::cmp::Ordering::Equal)
                .then_with(|| {
                    b.count
                        .partial_cmp(&a.count)
                        .unwrap_or(std::cmp::Ordering::Equal)
                })
                .then_with(|| a.rpc.cmp(&b.rpc))
        });

        out.items = items;
    }
    pub(super) async fn metrics(&self, method: &str, out: &mut MonitorResult) -> Result<()> {
        let started = tokio::time::Instant::now();
        let q = self.q;
        let dep = method == "GetDependency";
        let by = method == "ListEndpoints";
        let rpc = method == "GetEndpoint" && !q.rpc.is_empty();
        let audience = if dep {
            q.kind.as_str()
        } else if q.audience.is_empty() {
            "all"
        } else {
            &q.audience
        };
        let query = Query {
            request_id: String::new(),
            scope: String::new(),
            audience: audience.into(),
            endpoint: rpc.then(|| q.rpc.clone()),
            window_minutes: None,
            offset: 0,
        };
        let (from, to) = window(q)?;
        let mut measures = query.queries(self.reader, by);
        if !dep {
            add_latency_measure(&mut measures, "p50")?;
            add_latency_measure(&mut measures, "count")?;
        }
        let upper = metric_end(from, to, &q.to)?;
        let full = self.fetch_metrics(&q.from, &upper, &measures, true).await?;
        if full.results.iter().any(|m| m.truncated_groups) {
            out.truncated = true;
            return Ok(());
        }
        let seconds = (to - from).as_seconds_f64();
        if by {
            let mut items =
                self.ranking_items(&query, full.http_buckets(true, false)?, seconds, out)?;
            if can_recover(started) {
                self.recover_ranking(&mut items, &measures, &upper, from, seconds)
                    .await?;
            }
            Self::rank_items(items, out);
            return Ok(());
        }
        let mut rows = full.window_buckets(dep, false)?;
        let Some(mut whole) = rows.remove("") else {
            out.state = "no_data".into();
            return Ok(());
        };
        let kind = dep.then_some(q.kind.as_str());
        let mut summary = whole.project(kind, seconds)?;
        if summary.count == Some(0.) {
            out.state = "no_data".into();
            return Ok(());
        }
        let mut series = self
            .fetch_metrics(&q.from, &upper, &measures, false)
            .await?
            .window_buckets(dep, true)?;
        let probe_coverage = if dep {
            self.probe_coverage(
                &series,
                from,
                to,
                summary.count.unwrap_or_default(),
                measures.first().ok_or(BAD_DATA)?,
                started,
            )
            .await?
        } else {
            false
        };
        if !dep
            && can_recover(started)
            && let Some(start) = clipped_http_start(&series, from, &whole)?
            && let Ok(Ok(recovered)) = tokio::time::timeout(
                RECOVERY_TIMEOUT,
                self.recover_http(start, &upper, &measures, &whole, &series),
            )
            .await
        {
            (whole, series) = recovered;
            summary = whole.project(None, seconds)?;
        }
        summary.audience = audience.into();
        if rpc {
            summary.rpc = q.rpc.clone();
        }
        if (dep && !probe_coverage) || incomplete(&summary, dep) {
            out.state = PARTIAL.into();
        }
        whole.append_trend(series, kind, from, to, probe_coverage, out)?;
        if !dep && out.state == PARTIAL {
            clear_latency(&mut summary);
        }
        out.summary = Some(summary);
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_should_accept_sparse_groups_but_reject_contradictory_measurements() -> Result<()> {
        let mut bucket = Bucket {
            values: [
                None,
                None,
                None,
                Some(0.001),
                Some(0.002),
                Some(0.003),
                None,
            ],
            ..Bucket::default()
        };
        for kind in [None, Some("redis"), Some("postgres")] {
            let row = bucket.sparse_point(kind, 60.)?;
            assert!(incomplete(&row, kind.is_some()));
            assert_eq!(row.count, None);
            assert_eq!(row.p99_ms, Some(3.));
            assert!(bucket.project(kind, 60.).is_err());
        }
        bucket.values[0] = Some(0.);
        assert!(bucket.sparse_point(None, 60.).is_err());
        bucket.values[0] = None;
        bucket.values[1] = Some(1.);
        assert!(bucket.sparse_point(Some("redis"), 60.).is_err());
        bucket.values[1] = None;
        bucket.values[4] = Some(0.004);
        assert!(bucket.sparse_point(None, 60.).is_err());
        bucket.values[4] = Some(f64::MAX);
        bucket.values[5] = None;
        assert!(bucket.sparse_point(None, 60.).is_err());
        Ok(())
    }

    #[test]
    fn test_should_reject_measurements_conflicting_with_zero_traffic() {
        let mut bucket = Bucket::default();
        bucket.values[0] = Some(0.);
        bucket.latency_samples = Some(1.);
        assert!(bucket.checked_http(60.).is_err());
        bucket.latency_samples = None;
        bucket.stats.insert("connections".into(), 1.);
        for kind in ["postgres", "redis"] {
            assert!(bucket.project(Some(kind), 60.).is_err());
        }
    }

    #[test]
    fn test_should_distinguish_missing_timings_from_idle_minutes() -> Result<()> {
        let mut bucket = Bucket::default();
        bucket.values[0] = Some(0.);
        let idle = bucket.sparse_point(None, 60.)?;
        assert_eq!(idle.qps, Some(0.));
        assert!(!incomplete(&idle, false));
        bucket.values[0] = Some(6.);
        let busy = bucket.sparse_point(None, 60.)?;
        assert!(incomplete(&busy, false));
        assert_eq!(busy.qps, Some(0.1));
        assert_eq!(busy.p95_ms, None);
        Ok(())
    }

    #[test]
    fn test_should_validate_units_and_trend_timestamps_before_ranking() -> Result<()> {
        let read = |unit: &str, at: &str| {
            let results: Vec<_> = MEASURES.into_iter().chain([(LATENCY,"p50","")]).map(|(name,_,_)|
                json!({"name":name,"unit":if name==LATENCY{"s"}else{unit},"series":{"__all__":[{"timestamp":at,"value":1.0}]}})
            ).collect();
            let batch: Batch =
                serde_json::from_value(json!({"results":results})).map_err(|_| BAD_DATA)?;
            batch.admin_buckets(false, false, true)
        };
        let at = "2026-01-01T00:00:00Z";
        assert_eq!(read("{request}", at)?.len(), 1);
        assert!(read("bytes", at).is_err());
        assert!(read("{request}", "2026-01-01T00:00:37Z").is_err());
        Ok(())
    }
}

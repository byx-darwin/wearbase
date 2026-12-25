//! Fixed dependency statistics. Sample only from a selected server instance.

use std::{collections::BTreeMap, time::Duration};

use laravel::Application;
use opentelemetry::{
    KeyValue,
    metrics::{Counter, Histogram, Meter},
};
use tokio::time::{Instant, MissedTickBehavior, interval};

use super::probe;
use crate::modules::incident::Capture;

pub(super) const COUNT: &str = "wearbase.dependency.probes";
pub(super) const LATENCY: &str = "wearbase.dependency.duration";
pub(super) const STAT: &str = "wearbase.dependency.sample";
pub(super) const FIELD: &str = "wearbase.stat";
pub(super) const KIND: &str = "wearbase.dependency";
pub(super) const FAILURE: &str = "wearbase.failure";
pub(super) const PROBE_INTERVAL: Duration = Duration::from_secs(10);

type Values = BTreeMap<&'static str, f64>;

#[derive(Clone)]
pub(super) struct Probes {
    count: Counter<u64>,
    latency: Histogram<f64>,
    samples: Histogram<f64>,
    environment: KeyValue,
}

impl Probes {
    pub(super) fn new(meter: &Meter, environment: KeyValue) -> Self {
        Self {
            count: meter.u64_counter(COUNT).build(),
            latency: meter
                .f64_histogram(LATENCY)
                .with_unit("s")
                .with_boundaries(vec![
                    0.0001, 0.00025, 0.0005, 0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25,
                    0.5, 1., 2., 4.,
                ])
                .build(),
            samples: meter.f64_histogram(STAT).build(),
            environment,
        }
    }

    fn record(
        &self,
        kind: &'static str,
        start: Instant,
        values: Option<&Values>,
        previous: Option<&(Instant, Values)>,
    ) {
        let tags = [
            self.environment.clone(),
            KeyValue::new("wearbase.source", "wearbase"),
            KeyValue::new(KIND, kind),
        ];
        let mut probe_tags = tags.to_vec();
        probe_tags.push(KeyValue::new(
            FAILURE,
            if values.is_some() { "no" } else { "yes" },
        ));
        self.count.add(1, &probe_tags);
        self.latency
            .record(start.elapsed().as_secs_f64(), &probe_tags);
        if let Some(values) = values {
            for (name, value) in derive(values, start, previous) {
                let mut attrs = tags.to_vec();
                attrs.push(KeyValue::new(FIELD, name));
                self.samples.record(value, &attrs);
            }
        }
    }
}

pub(super) fn start(app: &Application, probes: Option<&Probes>) {
    for kind in ["postgres", "redis"] {
        tokio::spawn(run(app.clone(), kind, probes.cloned()));
    }
}

async fn run(app: Application, kind: &'static str, probes: Option<Probes>) {
    let mut previous = None;
    let mut observe = app
        .config()
        .get::<Capture>()
        .map(|capture| capture.dependency(kind));
    let mut timer = interval(PROBE_INTERVAL);
    timer.set_missed_tick_behavior(MissedTickBehavior::Skip);
    loop {
        timer.tick().await;
        let start = Instant::now();
        let values = app
            .scope(async || probe::sample(&app, kind).await)
            .await
            .ok();
        if let Some(observe) = &mut observe {
            observe(values.is_some());
        }
        if let Some(metrics) = &probes {
            metrics.record(kind, start, values.as_ref(), previous.as_ref());
            previous = values.map(|v| (start, v));
        }
    }
}

fn derive(current: &Values, now: Instant, previous: Option<&(Instant, Values)>) -> Values {
    let mut output = Values::new();
    for (&name, &value) in current {
        if !value.is_finite() || value < 0. {
            continue;
        }
        if matches!(name, "connections" | "memory_bytes") {
            output.insert(name, value);
        } else if let Some((instant, last)) = previous
            && let Some(before) = last.get(name)
        {
            let seconds = now.duration_since(*instant).as_secs_f64();
            if seconds > 0. && value >= *before {
                output.insert(name, (value - before) / seconds);
            }
        }
    }
    output
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn resets_and_missing_previous_counters_are_not_zero_rates() {
        let now = Instant::now();
        let current = Values::from([("connections", 3.), ("commands", 25.), ("evictions", 0.)]);
        assert_eq!(
            derive(&current, now, None),
            Values::from([("connections", 3.)])
        );
        let previous = (
            now - Duration::from_secs(10),
            Values::from([("commands", 5.), ("evictions", 3.)]),
        );
        assert_eq!(
            derive(&current, now, Some(&previous)),
            Values::from([("connections", 3.), ("commands", 2.)])
        );
    }
}

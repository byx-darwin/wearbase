//! Export unsampled requests in batches on the OpenTelemetry periodic reader thread.

use std::sync::Arc;

use anyhow::{Result, ensure};
use laravel::foundation::LogLayers;
use opentelemetry::{
    KeyValue,
    metrics::{Counter, Histogram, MeterProvider as _},
};
use opentelemetry_otlp::{MetricExporter, WithExportConfig as _, WithHttpConfig as _};
use opentelemetry_sdk::{
    Resource,
    metrics::{SdkMeterProvider, Temporality},
};
use tracing::{
    field::{Field, Visit},
    span::{Attributes, Id, Record},
};
use tracing_subscriber::{Layer, Registry, filter::filter_fn, layer::Context};

use super::{COUNT, LATENCY, RPC, SCOPE, TIMEOUT, Target};

#[derive(Clone, Default)]
pub(crate) struct Recorder {
    stats: Option<Arc<Instruments>>,
    pub(crate) capture: Option<crate::modules::incident::Capture>,
}

struct Instruments {
    _provider: SdkMeterProvider,
    signals: Option<super::signals::Signals>,
    probes: super::dependencies::Probes,
    count: Counter<u64>,
    duration: Histogram<f64>,
    environment: KeyValue,
}

impl Recorder {
    pub(super) fn new(target: &Target, token: &str, traces: bool, logs: bool) -> Result<Self> {
        // The SDK merges global OTLP headers. Never forward another project's credentials.
        for key in [
            "OTEL_EXPORTER_OTLP_HEADERS",
            "OTEL_EXPORTER_OTLP_METRICS_HEADERS",
        ] {
            ensure!(
                std::env::var_os(key).is_none(),
                "remove {key} before enabling WearBase metrics"
            );
        }
        for (enabled, key) in [
            (traces, "OTEL_EXPORTER_OTLP_TRACES_HEADERS"),
            (logs, "OTEL_EXPORTER_OTLP_LOGS_HEADERS"),
        ] {
            ensure!(
                !enabled || std::env::var_os(key).is_none(),
                "remove {key} before enabling Traceway"
            );
        }
        let client = reqwest::blocking::Client::builder()
            .tls_backend_preconfigured(crate::integrations::build_tls_config()?)
            .dns_resolver(target.dns.clone())
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(TIMEOUT)
            .build()?;
        let exporter = MetricExporter::builder()
            .with_http()
            .with_http_client(client.clone())
            .with_endpoint(target.base.join("/api/otel/v1/metrics")?.to_string())
            .with_headers([("Authorization".to_owned(), format!("Bearer {token}"))].into())
            .with_temporality(Temporality::Delta)
            .build()
            .map_err(|_| anyhow::anyhow!("invalid OTLP metrics configuration"))?;
        let environment = KeyValue::new("deployment.environment.name", target.environment.clone());
        let resource = Resource::builder_empty()
            .with_service_name(target.service.clone())
            .with_attribute(environment.clone())
            .build();
        let signals =
            super::signals::Signals::build(target, token, &client, &resource, traces, logs)?;
        let provider = SdkMeterProvider::builder()
            .with_resource(resource)
            .with_periodic_exporter(exporter)
            .build();
        let meter = provider.meter(env!("CARGO_PKG_NAME"));
        let count = meter.u64_counter(COUNT).with_unit("{request}").build();
        let duration = meter
            .f64_histogram(LATENCY)
            .with_unit("s")
            .with_boundaries(vec![
                0.0001, 0.00025, 0.0005, 0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.075, 0.1, 0.25,
                0.5, 0.75, 1.0, 2.5, 5.0, 7.5, 10.0, 30.0, 60.0,
            ])
            .build();
        Ok(Self {
            capture: None,
            stats: Some(Arc::new(Instruments {
                _provider: provider,
                signals,
                probes: super::dependencies::Probes::new(&meter, environment.clone()),
                count,
                duration,
                environment,
            })),
        })
    }

    pub(crate) fn dependency_config(
        &self,
        env: &laravel::config::Env,
        sql: bool,
    ) -> Result<Option<Self>> {
        if !env
            .get::<bool>("WEARBASE_DEPENDENCY_METRICS")
            .unwrap_or_default()
        {
            return Ok(None);
        }
        ensure!(
            sql && (self.stats.is_some() || self.capture.is_some()),
            "dependency probes require SQL and either a Traceway exporter or incident capture"
        );
        Ok(Some(self.clone()))
    }

    pub(crate) fn start_probes(&self, app: &laravel::Application) {
        super::dependencies::start(app, self.stats.as_ref().map(|stats| &stats.probes));
    }

    pub(crate) fn signals(&self) -> Option<super::signals::Signals> {
        self.stats.as_ref()?.signals.clone()
    }

    pub(crate) fn install(self, layers: &mut LogLayers) {
        if let Some(signals) = self.signals() {
            signals.install(layers);
        }
        if self.stats.is_some() || self.capture.is_some() {
            layers.layer(self.with_filter(filter_fn(|meta| {
                meta.is_span() && meta.target() == "laravel::request" && meta.name() == "request"
            })));
        }
    }
}

struct Sample {
    started: std::time::Instant,
    request_id: String,
    route: String,
    method: String,
    status: i64,
}

impl Visit for Sample {
    fn record_str(&mut self, field: &Field, value: &str) {
        match field.name() {
            "id" => value.clone_into(&mut self.request_id),
            "http.route" => value.clone_into(&mut self.route),
            "http.request.method" => value.clone_into(&mut self.method),
            _ => {}
        }
    }
    fn record_i64(&mut self, field: &Field, value: i64) {
        if field.name() == "http.response.status_code" {
            self.status = value;
        }
    }
    fn record_debug(&mut self, _: &Field, _: &dyn std::fmt::Debug) {}
}

impl Layer<Registry> for Recorder {
    fn on_new_span(&self, attrs: &Attributes<'_>, id: &Id, ctx: Context<'_, Registry>) {
        if let Some(span) = ctx.span(id) {
            let mut sample = Sample {
                started: std::time::Instant::now(),
                request_id: String::new(),
                route: String::new(),
                method: String::new(),
                status: 0,
            };
            attrs.record(&mut sample);
            span.extensions_mut().insert(sample);
        }
    }

    fn on_record(&self, id: &Id, values: &Record<'_>, ctx: Context<'_, Registry>) {
        if let Some(span) = ctx.span(id)
            && let Some(sample) = span.extensions_mut().get_mut::<Sample>()
        {
            values.record(sample);
            super::signals::record_route(&sample.method, &sample.route);
        }
    }

    fn on_close(&self, id: Id, ctx: Context<'_, Registry>) {
        let Some(sample) = ctx
            .span(&id)
            .and_then(|s| s.extensions_mut().remove::<Sample>())
        else {
            return;
        };
        let Some((name, category)) = super::endpoint(&sample.method, &sample.route) else {
            return;
        };
        let class = match sample.status / 100 {
            2 => "2xx",
            3 => "3xx",
            4 => "4xx",
            5 => "5xx",
            _ => return,
        };
        if class == "5xx"
            && let Some(capture) = &self.capture
        {
            capture.http(&name, sample.request_id);
        }
        let Some(ref stats) = self.stats else { return };
        let tags = [
            KeyValue::new("wearbase.source", "wearbase"),
            stats.environment.clone(),
            KeyValue::new(SCOPE, category.scope()),
            KeyValue::new("wearbase.category", category.name()),
            KeyValue::new(RPC, name),
            KeyValue::new("wearbase.status_class", class),
        ];
        stats.count.add(1, &tags);
        stats
            .duration
            .record(sample.started.elapsed().as_secs_f64(), &tags);
    }
}

#[cfg(test)]
mod tests {
    use laravel::config::Env;

    use super::Recorder;

    #[test]
    fn dependency_probes_require_sql_and_at_least_one_sink() -> anyhow::Result<()> {
        let env = Env::from_iter([("WEARBASE_DEPENDENCY_METRICS", "true")]);
        assert!(Recorder::default().dependency_config(&env, true).is_err());
        let ops = Recorder {
            stats: None,
            capture: Some(crate::modules::incident::Capture::default()),
        };
        assert!(ops.dependency_config(&env, false).is_err());
        assert!(ops.dependency_config(&env, true)?.is_some());
        let disabled = Env::from_iter([("WEARBASE_DEPENDENCY_METRICS", "false")]);
        assert!(ops.dependency_config(&disabled, true)?.is_none());
        Ok(())
    }
}

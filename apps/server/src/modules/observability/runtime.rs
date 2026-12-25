//! Per-instance upstream limits and short-lived, credential-free aggregate cache.
use std::{
    collections::HashMap,
    sync::{Arc, Mutex, OnceLock, Weak},
    time::{Duration, Instant},
};

use prost::Message;
use tokio::sync::{OnceCell, OwnedSemaphorePermit, Semaphore};

use crate::{
    domain::{ApiError, BusinessCode, invalid},
    integrations::traceway::{self, Catalog, Reader},
    proto::admin::v1::{MonitorQuery, MonitorResult},
    service::AppState,
    store::Store,
};

type QueryCell = Arc<OnceCell<Result<MonitorResult, ApiError>>>;
type Cache = HashMap<(String, Vec<u8>), (Instant, QueryCell)>;
pub(crate) struct Runtime {
    reader: Option<Arc<Reader>>,
    evaluator: Option<Arc<Reader>>,
    pub(super) evaluation_enabled: bool,
    pub(super) delivery_enabled: bool,
    catalog: OnceLock<Catalog>,
    slots: Semaphore,
    clients: Mutex<HashMap<String, Weak<Semaphore>>>,
    entries: Mutex<Cache>,
}
impl std::fmt::Debug for Runtime {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Monitoring")
            .field("configured", &self.reader.is_some())
            .finish_non_exhaustive()
    }
}
impl Default for Runtime {
    fn default() -> Self {
        Self::new(None, false, false)
    }
}
fn busy() -> ApiError {
    ApiError::rate_limited(Some(1))
}
impl Runtime {
    pub(crate) fn new(reader: Option<Arc<Reader>>, evaluate: bool, delivery_enabled: bool) -> Self {
        Self {
            delivery_enabled,
            evaluation_enabled: evaluate && reader.is_some(),
            reader: reader.as_ref().map(|source| Arc::new(source.for_admin())),
            evaluator: reader
                .filter(|_| evaluate)
                .map(|source| Arc::new(source.for_admin())),
            catalog: OnceLock::new(),
            slots: Semaphore::new(8),
            clients: Mutex::default(),
            entries: Mutex::default(),
        }
    }
    pub(super) fn acquire(&self, id: &str) -> Result<OwnedSemaphorePermit, ApiError> {
        let mut clients = self.clients.lock().map_err(|_| busy())?;
        clients.retain(|_, v| v.strong_count() > 0);
        let client = clients.get(id).and_then(Weak::upgrade).unwrap_or_else(|| {
            let client = Arc::new(Semaphore::new(2));
            clients.insert(id.to_owned(), Arc::downgrade(&client));
            client
        });
        client.try_acquire_owned().map_err(|_| busy())
    }
    fn cell(&self, method: &str, q: &MonitorQuery) -> Result<QueryCell, ApiError> {
        if !matches!(
            method,
            "GetOverview" | "GetEndpoint" | "GetDependency" | "ListEndpoints"
        ) || q.encoded_len() > 512
            || !q.request_id.is_empty()
            || !q.trace_id.is_empty()
            || !q.root_span_id.is_empty()
            || !q.event.is_empty()
            || !q.module.is_empty()
            || !q.operation.is_empty()
        {
            return Ok(Arc::default());
        }
        let mut entries = self.entries.lock().map_err(|_| busy())?;
        // Concurrent waiters share even a failed read. Only successful values
        // survive the next lookup, so a fresh request can recover immediately.
        entries.retain(|_, (t, cell)| {
            t.elapsed() < Duration::from_secs(15) && cell.get().is_none_or(Result::is_ok)
        });
        let key = (method.to_owned(), q.encode_to_vec());
        if let Some((_, cell)) = entries.get(&key) {
            return Ok(cell.clone());
        }
        if entries.len() >= 64 {
            return Ok(Arc::default());
        }
        let cell = QueryCell::default();
        entries.insert(key, (Instant::now(), cell.clone()));
        Ok(cell)
    }
    pub(super) async fn fetch(
        &self,
        method: &str,
        q: &MonitorQuery,
        pg: bool,
        redis: bool,
    ) -> Result<MonitorResult, ApiError> {
        let cell = self.cell(method, q)?;
        cell.get_or_init(|| async {
            let _permit = self.slots.try_acquire().map_err(|_| busy())?;
            traceway::admin_query(
                self.reader.clone(),
                self.catalog.get().cloned().unwrap_or_default(),
                method,
                q,
                pg,
                redis,
            )
            .await
            .map_err(|reason| match reason {
                "invalid_query" => invalid("query", "invalid"),
                _ => ApiError::new(BusinessCode::ServiceUnavailable),
            })
        })
        .await
        .clone()
    }
}

pub(super) async fn read(
    state: &AppState,
    method: &str,
    q: &MonitorQuery,
) -> Result<MonitorResult, ApiError> {
    if !matches!(method, "GetOverview" | "GetEndpoint" | "GetDependency") {
        return Err(super::denied());
    }
    state.monitoring.fetch(method, q, false, false).await
}

/// The scheduler runs a single evaluation at a time, outside both the Agent and UI budgets.
pub(super) async fn evaluate(
    state: &AppState,
    method: &str,
    q: &MonitorQuery,
) -> Result<MonitorResult, ApiError> {
    if !matches!(method, "GetOverview" | "GetEndpoint" | "GetDependency") {
        return Err(super::denied());
    }
    let runtime = &state.monitoring;
    traceway::admin_query(
        runtime.evaluator.clone(),
        runtime.catalog.get().cloned().unwrap_or_default(),
        method,
        q,
        false,
        false,
    )
    .await
    .map_err(|reason| match reason {
        "invalid_query" => invalid("query", "invalid"),
        _ => ApiError::new(BusinessCode::ServiceUnavailable),
    })
}

pub(crate) fn start(app: &laravel::Application, catalog: &Catalog) {
    let Some(runtime) = app.config().get::<Arc<Runtime>>() else {
        return;
    };
    if runtime.catalog.set(catalog.clone()).is_err() || !runtime.evaluation_enabled {
        return;
    }
    let app = app.clone();
    tokio::spawn(async move {
        let state = app.resolve::<AppState>().await;
        if matches!(state.store, Store::Sql(_)) {
            app.scope(async || super::alerts::run(&state).await).await;
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn test_should_limit_clients_and_never_cache_details() -> Result<(), ApiError> {
        let rt = Runtime::default();
        let a = rt.acquire("one")?;
        let _b = rt.acquire("one")?;
        assert!(rt.acquire("one").is_err());
        assert!(rt.acquire("two").is_ok());
        drop(a);
        assert!(rt.acquire("one").is_ok());
        let q = MonitorQuery::default();
        for (method, expected) in [
            ("GetOverview", true),
            ("GetTrace", false),
            ("ListLogs", false),
        ] {
            assert_eq!(
                Arc::ptr_eq(&rt.cell(method, &q)?, &rt.cell(method, &q)?),
                expected
            );
        }
        let first = rt.cell("GetOverview", &q)?;
        for offset in 1..64 {
            rt.cell(
                "ListEndpoints",
                &MonitorQuery {
                    offset,
                    ..Default::default()
                },
            )?;
        }
        assert!(Arc::ptr_eq(&first, &rt.cell("GetOverview", &q)?));
        Ok(())
    }
}

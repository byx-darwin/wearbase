//! Request completion and panic hooks never wait for `PostgreSQL`.

use std::sync::{Arc, OnceLock};

use laravel::{Application, db};
use sha2::{Digest, Sha256};
use tokio::sync::mpsc;

use super::{now, unavailable};

struct Fault {
    category: &'static str,
    summary: String,
    request_id: String,
    timestamp: i64,
}

#[derive(Clone, Default)]
pub(crate) struct Capture {
    requests: Arc<OnceLock<mpsc::Sender<Fault>>>,
    transitions: Arc<OnceLock<mpsc::Sender<Fault>>>,
}

impl Capture {
    pub(crate) fn start(&self, app: Application) {
        let (tx, rx) = mpsc::channel(512);
        if self.requests.set(tx.clone()).is_err() {
            return;
        }
        let previous = std::panic::take_hook();
        std::panic::set_hook(Box::new(move |info| {
            if let Some(location) = info.location() {
                let file = location.file().rsplit('/').next().unwrap_or("unknown");
                let _ = tx.try_send(Fault {
                    category: "rust.panic",
                    summary: format!("{file}:{}", location.line()),
                    request_id: String::new(),
                    timestamp: now(),
                });
            }
            previous(info);
        }));
        let (transitions, changes) = mpsc::channel(64);
        let _ = self.transitions.set(transitions);
        tokio::spawn(super::sweep_leases(app.clone()));
        tokio::spawn(consume(app.clone(), rx, false));
        tokio::spawn(consume(app, changes, true));
    }

    /// A single sampler owns this observer. On backpressure retain the first
    /// unsent transition and its recovery, retrying even on unchanged samples.
    pub(crate) fn dependency(&self, kind: &'static str) -> impl FnMut(bool) + use<> {
        let transitions = self.transitions.clone();
        let mut healthy = true;
        let mut pending = std::collections::VecDeque::new();
        move |ok| {
            if healthy != ok {
                let category = match (kind, ok) {
                    ("postgres", false) => "postgres.probe_failed",
                    ("postgres", true) => "postgres.probe_recovered",
                    ("redis", false) => "redis.probe_failed",
                    ("redis", true) => "redis.probe_recovered",
                    _ => return,
                };
                healthy = ok;
                pending.push_back(Fault {
                    category,
                    summary: category.to_owned(),
                    request_id: String::new(),
                    timestamp: now(),
                });
            }
            if let Some(tx) = transitions.get() {
                while let Some(fault) = pending.pop_front() {
                    if let Err(error) = tx.try_send(fault) {
                        pending.push_front(error.into_inner());
                        break;
                    }
                }
            }
            // Three alternating states A/B/A collapse to the first A. Keep
            // the original observation time and never reorder a recovery.
            if pending.len() > 2 {
                pending.truncate(1);
                tracing::warn!(name: "wearbase.incident.transitions.coalesced", kind, "dependency transitions coalesced during backpressure");
            }
        }
    }

    pub(crate) fn http(&self, name: &str, request_id: String) {
        if let Some(tx) = self.requests.get() {
            let _ = tx.try_send(Fault {
                category: "http.5xx",
                summary: name.to_owned(),
                request_id,
                timestamp: now(),
            });
        }
    }
}
async fn consume(app: Application, mut rx: mpsc::Receiver<Fault>, transition: bool) {
    let version = &app
        .config()
        .section::<crate::deployment::Deployment>()
        .version;
    while let Some(fault) = rx.recv().await {
        let bucket = if transition {
            fault.timestamp
        } else {
            fault.timestamp / 60
        };
        let fingerprint = Sha256::digest(format!(
            "{version}\0{}\0{}\0{bucket}",
            fault.category, fault.summary
        ));
        let mut id = hex::encode(fingerprint);
        id.truncate(32);
        for attempt in 0_u32.. {
            if app
                .scope(async || fault.persist(version, &id).await)
                .await
                .is_ok()
            {
                break;
            }
            if attempt == 2 && !transition {
                tracing::warn!(name: "wearbase.incident.persistence.unavailable", "incident persistence unavailable");
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(if transition {
                5000
            } else {
                500
            }))
            .await;
        }
    }
}

impl Fault {
    async fn persist(&self, version: &str, id: &str) -> anyhow::Result<()> {
        let Self {
            category,
            summary,
            request_id,
            timestamp,
        } = self;
        let category = *category;
        let timestamp = *timestamp;
        db::query!(
            "INSERT INTO wearbase_incidents AS i
            (id, category, summary, request_id, version, created_at, updated_at)
            VALUES ({id},{category},{summary},{request_id},{version},{timestamp},{timestamp})
            ON CONFLICT(id) DO UPDATE SET occurrences=i.occurrences+1,
            updated_at=GREATEST(i.updated_at,EXCLUDED.updated_at)"
        )
        .insert()
        .await
        .map_err(unavailable)?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dependency_probes_keep_sampling_during_backpressure() -> anyhow::Result<()> {
        let capture = Capture::default();
        let (tx, mut rx) = mpsc::channel(1);
        assert!(capture.transitions.set(tx).is_ok());
        let mut postgres = capture.dependency("postgres");
        let mut redis = capture.dependency("redis");
        postgres(false);
        redis(false);
        redis(true);
        assert_eq!(rx.try_recv()?.category, "postgres.probe_failed");
        redis(true);
        assert_eq!(rx.try_recv()?.category, "redis.probe_failed");
        redis(true);
        assert_eq!(rx.try_recv()?.category, "redis.probe_recovered");
        redis(true);
        assert!(rx.try_recv().is_err());
        Ok(())
    }

    #[test]
    fn dependency_probes_coalesce_flapping_when_saturated() -> anyhow::Result<()> {
        let capture = Capture::default();
        let (tx, mut rx) = mpsc::channel(1);
        assert!(capture.transitions.set(tx).is_ok());
        let mut observe = capture.dependency("postgres");
        observe(true);
        assert!(rx.try_recv().is_err());
        observe(false);
        for _ in 0..100 {
            observe(true);
            observe(false);
        }
        observe(true);
        assert_eq!(rx.try_recv()?.category, "postgres.probe_failed");
        observe(true);
        assert_eq!(rx.try_recv()?.category, "postgres.probe_recovered");
        observe(true);
        assert!(rx.try_recv().is_err());
        Ok(())
    }
}

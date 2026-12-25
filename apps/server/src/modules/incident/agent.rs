//! Independent machine identities for diagnostics and read-only metrics.

use std::{
    collections::VecDeque,
    net::IpAddr,
    sync::{Arc, Mutex, PoisonError},
    time::{Duration, Instant},
};

use anyhow::{Context, Result, ensure};
use ipnet::IpNet;
use laravel::config::Env;
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;
use tokio::sync::{OwnedSemaphorePermit, Semaphore, oneshot};

#[derive(Clone, Default)]
pub(crate) struct Gateway {
    pub(crate) reader: Option<Arc<crate::integrations::traceway::Reader>>,
    pub(crate) monitor: Option<[u8; 32]>,
    pub(crate) threshold_delivery: bool,
    policy: Option<Arc<Policy>>,
    active: Slot,
    notifier: Slot,
}

type Slot = Arc<Mutex<Option<oneshot::Sender<()>>>>;

struct Policy {
    notification: Option<[u8; 32]>,
    diagnostic: Option<[u8; 32]>,
    metrics: Option<[u8; 32]>,
    networks: Vec<IpNet>,
    connections: Arc<Semaphore>,
    requests: Mutex<VecDeque<Instant>>,
}

#[derive(Clone, Copy)]
pub(crate) enum Channel {
    Diagnostic,
    Notification,
    Metrics,
}

pub(crate) enum Session {
    Diagnostic,
    Notification,
    Metrics(MetricsSession),
}

pub(crate) struct MetricsSession {
    _permit: OwnedSemaphorePermit,
    policy: Arc<Policy>,
}

impl MetricsSession {
    // One machine credential shares a sliding window across reconnects.
    pub(crate) fn allow_frame(&self) -> bool {
        let mut requests = self
            .policy
            .requests
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        let now = Instant::now();
        while requests
            .front()
            .is_some_and(|at| now.duration_since(*at) >= Duration::from_secs(10))
        {
            requests.pop_front();
        }
        if requests.len() >= 30 {
            return false;
        }
        requests.push_back(now);
        true
    }
}

fn digest(env: &Env, name: &str) -> Result<Option<[u8; 32]>> {
    env.get::<String>(name)
        .map(|value| {
            let mut bytes = [0; 32];
            hex::decode_to_slice(value, &mut bytes)
                .map_err(|_| anyhow::anyhow!("invalid {name}"))?;
            Ok(bytes)
        })
        .transpose()
}

pub(crate) enum Denial {
    Disabled,
    Forbidden,
    Unauthorized,
    Busy,
}

impl Gateway {
    pub(crate) fn from_env(env: &Env) -> Result<Self> {
        let notification = digest(env, "WEARBASE_NOTIFY_TOKEN_SHA256")?;
        let diagnostic = digest(env, "WEARBASE_AGENT_TOKEN_SHA256")?;
        let metrics = digest(env, "WEARBASE_METRICS_TOKEN_SHA256")?;
        let networks = env.get::<String>("WEARBASE_AGENT_ALLOWED_CIDRS");
        if let Some(hash) = notification {
            ensure!(
                env.get::<bool>("WEARBASE_OPS_ENABLED").unwrap_or_default(),
                "notification channel requires incident processing"
            );
            ensure!(
                [
                    diagnostic,
                    metrics,
                    digest(env, "WEARBASE_MONITOR_TOKEN_SHA256")?
                ]
                .into_iter()
                .flatten()
                .all(|other| !bool::from(hash.ct_eq(&other))),
                "notification credentials must be distinct"
            );
        }
        if diagnostic.is_none() && metrics.is_none() {
            ensure!(networks.is_none(), "missing agent or metrics token digest");
            return Ok(Self::default());
        }
        if let Some(hash) = metrics {
            let monitor = digest(env, "WEARBASE_MONITOR_TOKEN_SHA256")?;
            ensure!(
                [diagnostic, monitor]
                    .into_iter()
                    .flatten()
                    .all(|other| !bool::from(hash.ct_eq(&other))),
                "metrics credentials must differ from agent and monitor"
            );
        }
        let networks = networks
            .context("missing WEARBASE_AGENT_ALLOWED_CIDRS")?
            .split(',')
            .map(|item| item.trim().parse::<IpNet>())
            .collect::<Result<Vec<_>, _>>()
            .context("invalid WEARBASE_AGENT_ALLOWED_CIDRS")?;
        ensure!(
            networks.iter().all(|network| network.prefix_len() > 0),
            "agent allowlist must not contain a catch-all network"
        );
        Ok(Self {
            policy: Some(Arc::new(Policy {
                notification,
                diagnostic,
                metrics,
                networks,
                connections: Arc::new(Semaphore::new(4)),
                requests: Mutex::default(),
            })),
            ..Self::default()
        })
    }

    pub(crate) fn enable_ops(&mut self, env: &Env, persistent: bool) -> Result<()> {
        ensure!(persistent, "WEARBASE_OPS_ENABLED requires SQL");
        let diagnostic = self
            .policy
            .as_ref()
            .and_then(|policy| policy.diagnostic)
            .context("incident processing requires an agent")?;
        let hash =
            digest(env, "WEARBASE_MONITOR_TOKEN_SHA256")?.context("missing monitor digest")?;
        ensure!(
            !bool::from(hash.ct_eq(&diagnostic)),
            "monitor and agent credentials must differ"
        );
        self.threshold_delivery = env
            .get::<bool>("WEARBASE_ALERT_DELIVERY_ENABLED")
            .unwrap_or_default()
            && self
                .policy
                .as_ref()
                .is_some_and(|policy| policy.notification.is_some());
        self.monitor = Some(hash);
        Ok(())
    }

    pub(crate) fn authorize(
        &self,
        channel: Channel,
        peer: Option<IpAddr>,
        token: Option<&[u8; 32]>,
    ) -> Result<Session, Denial> {
        let policy = self.policy.as_ref().ok_or(Denial::Disabled)?;
        let hash = match channel {
            Channel::Notification => policy.notification,
            Channel::Diagnostic => policy.diagnostic,
            Channel::Metrics => policy.metrics,
        }
        .ok_or(Denial::Disabled)?;
        let ip = peer.ok_or(Denial::Forbidden)?.to_canonical();
        if !policy.networks.iter().any(|net| net.contains(&ip)) {
            return Err(Denial::Forbidden);
        }
        if !token.is_some_and(|token| bool::from(hash.ct_eq(token))) {
            return Err(Denial::Unauthorized);
        }
        match channel {
            Channel::Notification => Ok(Session::Notification),
            Channel::Diagnostic => Ok(Session::Diagnostic),
            Channel::Metrics => Ok(Session::Metrics(MetricsSession {
                _permit: policy
                    .connections
                    .clone()
                    .try_acquire_owned()
                    .map_err(|_| Denial::Busy)?,
                policy: Arc::clone(policy),
            })),
        }
    }

    // Called only after a successful upgrade. A failed handshake cannot evict the live agent.
    pub(crate) fn connect(&self, channel: Channel) -> oneshot::Receiver<()> {
        let (tx, rx) = oneshot::channel();
        let slot = if matches!(channel, Channel::Notification) {
            &self.notifier
        } else {
            &self.active
        };
        let previous = slot
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .replace(tx);
        if let Some(previous) = previous {
            let _ = previous.send(());
        }
        rx
    }
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub(crate) enum Frame {
    Heartbeat {},
    Ack {
        event_id: String,
    },
    Result {
        event_id: String,
        result_json: String,
    },
    Failed {
        event_id: String,
        retryable: bool,
        error_message: String,
    },
}

#[derive(PartialEq, Eq)]
enum State {
    Sent,
    Acknowledged,
    Succeeded,
    Failed(bool, [u8; 32]),
}

pub(crate) struct Probe {
    pub(crate) id: String,
    state: State,
}

impl Probe {
    pub(crate) fn new() -> Result<Self> {
        let mut bytes = [0; 16];
        getrandom::getrandom(&mut bytes)
            .map_err(|_| anyhow::anyhow!("agent event ID unavailable"))?;
        Ok(Self {
            id: hex::encode(bytes),
            state: State::Sent,
        })
    }

    pub(crate) fn event(&self) -> Value {
        json!({"kind":"event", "event_id":self.id, "event":{
            "event_id":self.id, "event_type":"wearbase.ping", "source":"wearbase",
            "payload_json":"{}", "reply_required":true
        }})
    }

    pub(crate) fn outcome(&self) -> Option<&'static str> {
        match self.state {
            State::Succeeded => Some("succeeded"),
            State::Failed(..) => Some("failed"),
            _ => None,
        }
    }

    pub(crate) fn receive(&mut self, text: &str) -> Result<Value, &'static str> {
        let frame = serde_json::from_str(text).map_err(|_| "invalid_frame")?;
        let next = match frame {
            Frame::Heartbeat {} => return Ok(json!({"kind":"heartbeat"})),
            Frame::Ack { event_id } if event_id == self.id => State::Acknowledged,
            Frame::Result {
                event_id,
                result_json,
            } if event_id == self.id => {
                if serde_json::from_str::<Value>(&result_json).ok() != Some(json!({"ok": true})) {
                    return Err("invalid_result");
                }
                State::Succeeded
            }
            Frame::Failed {
                event_id,
                retryable,
                error_message,
            } if event_id == self.id => {
                if error_message.trim().is_empty() || error_message.len() > 512 {
                    return Err("invalid_failure");
                }
                State::Failed(retryable, Sha256::digest(error_message).into())
            }
            _ => return Err("unknown_event"),
        };
        if self.state == State::Sent && next != State::Acknowledged {
            return Err("ack_required");
        }
        if self.outcome().is_some() && self.state != next {
            return Err("event_completed");
        }
        self.state = next;
        Ok(json!({"kind":"accepted", "event_id":self.id}))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_should_reject_invalid_or_reused_metrics_identity() {
        let digest = hex::encode(Sha256::digest(b"sample"));
        let metrics = ("WEARBASE_METRICS_TOKEN_SHA256", digest.as_str());
        let cidrs = ("WEARBASE_AGENT_ALLOWED_CIDRS", "127.0.0.1/32");
        for settings in [
            vec![metrics],
            vec![cidrs, (metrics.0, "bad")],
            vec![
                cidrs,
                metrics,
                ("WEARBASE_AGENT_TOKEN_SHA256", digest.as_str()),
            ],
            vec![
                cidrs,
                metrics,
                ("WEARBASE_MONITOR_TOKEN_SHA256", digest.as_str()),
            ],
        ] {
            assert!(Gateway::from_env(&Env::from_iter(settings)).is_err());
        }
    }

    #[test]
    fn test_should_reject_partial_or_unrestricted_machine_settings() {
        let hash = hex::encode(Sha256::digest(b"test"));
        let token = ("WEARBASE_AGENT_TOKEN_SHA256", hash.as_str());
        let cidrs = "WEARBASE_AGENT_ALLOWED_CIDRS";
        for settings in [
            vec![token],
            vec![(cidrs, "127.0.0.1/32")],
            vec![token, (cidrs, "bad")],
            vec![token, (cidrs, "0.0.0.0/0")],
            vec![token, (cidrs, "::/0")],
            vec![(token.0, "bad"), (cidrs, "127.0.0.1/32")],
        ] {
            assert!(Gateway::from_env(&Env::from_iter(settings)).is_err());
        }
    }

    #[test]
    fn test_should_require_peer_and_allow_mapped_ipv4() -> Result<()> {
        let hash = Sha256::digest(b"test");
        let encoded = hex::encode(hash);
        let gateway = Gateway::from_env(&Env::from_iter([
            ("WEARBASE_AGENT_TOKEN_SHA256", encoded.as_str()),
            ("WEARBASE_AGENT_ALLOWED_CIDRS", "127.0.0.1/32, ::1/128"),
        ]))?;
        assert!(matches!(
            gateway.authorize(Channel::Diagnostic, None, Some(hash.as_ref())),
            Err(Denial::Forbidden)
        ));
        for peer in ["::ffff:127.0.0.1", "::1"] {
            assert!(
                gateway
                    .authorize(
                        Channel::Diagnostic,
                        Some(peer.parse()?),
                        Some(hash.as_ref())
                    )
                    .is_ok()
            );
        }
        Ok(())
    }

    #[test]
    fn test_should_not_advance_on_invalid_or_conflicting_receipts() -> Result<()> {
        let mut probe = Probe::new()?;
        let ack = json!({"kind":"ack","event_id":probe.id}).to_string();
        let invalid = json!({"kind":"result","event_id":probe.id,"result_json":"{}"}).to_string();
        let mut failed =
            json!({"kind":"failed","event_id":probe.id,"retryable":false,"error_message":"busy"});
        for text in [
            "{",
            r#"{"kind":"heartbeat","extra":1}"#,
            r#"{"kind":"wrong"}"#,
        ] {
            assert_eq!(probe.receive(text), Err("invalid_frame"));
        }
        assert_eq!(probe.receive(&failed.to_string()), Err("ack_required"));
        assert!(probe.receive(&ack).is_ok());
        assert!(probe.receive(&ack).is_ok());
        assert_eq!(probe.receive(&invalid), Err("invalid_result"));
        assert!(probe.outcome().is_none());
        assert!(probe.receive(&failed.to_string()).is_ok());
        assert!(probe.receive(&failed.to_string()).is_ok());
        *failed.get_mut("retryable").context("missing retryable")? = json!(true);
        assert_eq!(probe.receive(&failed.to_string()), Err("event_completed"));
        assert_eq!(probe.outcome(), Some("failed"));
        Ok(())
    }
}

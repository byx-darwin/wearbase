//! Agent-only WebSocket upgrade. Volo owns framing and Laravel owns the HTTP boundary.

use std::{
    sync::{Arc, Mutex},
    time::Duration,
};

use axum::{body::Body, extract::ConnectInfo};
use futures_util::{SinkExt, StreamExt};
use http::{StatusCode, header, request::Parts};
use laravel::{
    http::{Request, Response},
    prelude::Inject,
};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio::time::{Instant, sleep_until, timeout};
use tungstenite::protocol::CloseFrame;
use volo_http::{
    context::ServerContext,
    server::{
        extract::FromContext,
        utils::ws::{Message, WebSocket, WebSocketUpgrade},
    },
};

use crate::{
    integrations::traceway::{Catalog, Query, Reader},
    modules::incident::{
        agent::{Channel, Denial, Gateway, MetricsSession, Probe, Session},
        repository as dispatch,
    },
};

const FRAME_LIMIT: usize = 16 * 1024;
const HEARTBEAT: Duration = Duration::from_secs(90);
const PROBE_TIMEOUT: Duration = Duration::from_secs(45);
const PROBE_INTERVAL: Duration = Duration::from_secs(300);

#[derive(Clone)]
struct Credential(Option<[u8; 32]>);
type Pending = Arc<Mutex<Option<WebSocketUpgrade>>>;

// Extracting the Volo handle does not start the upgrade. Only the authenticated
// Laravel handler can consume it and return 101.
pub(crate) async fn prepare(context: &mut ServerContext, parts: &mut Parts) {
    let headers = &mut parts.headers;
    let token = headers.get_all("x-agent-token").iter().count() == 1;
    let digest = headers
        .remove("x-agent-token")
        .filter(|v| token && (32..=256).contains(&v.len()))
        .map(|v| Sha256::digest(v.as_bytes()).into());
    parts.extensions.insert(Credential(digest));
    let valid_key = headers
        .get(header::SEC_WEBSOCKET_KEY)
        .and_then(|v| data_encoding::BASE64.decode(v.as_bytes()).ok())
        .is_some_and(|bytes| bytes.len() == 16);
    if valid_key
        && headers.get_all(header::SEC_WEBSOCKET_KEY).iter().count() == 1
        && headers.get_all(header::CONNECTION).iter().any(|value| {
            value.to_str().is_ok_and(|list| {
                list.split(',')
                    .any(|v| v.trim().eq_ignore_ascii_case("upgrade"))
            })
        })
        && let Ok(upgrade) = WebSocketUpgrade::from_context(context, parts).await
    {
        parts.extensions.insert(Arc::new(Mutex::new(Some(upgrade))));
    }
}

pub(crate) async fn stream(gateway: Inject<Gateway>, request: Request) -> Response {
    upgrade(gateway, &request, Channel::Diagnostic)
}

pub(crate) async fn notifications(gateway: Inject<Gateway>, request: Request) -> Response {
    upgrade(gateway, &request, Channel::Notification)
}

pub(crate) async fn metrics(gateway: Inject<Gateway>, request: Request) -> Response {
    upgrade(gateway, &request, Channel::Metrics)
}

fn upgrade(gateway: Inject<Gateway>, request: &Request, channel: Channel) -> Response {
    let peer = request
        .extension::<ConnectInfo<std::net::SocketAddr>>()
        .map(|peer| peer.0.ip());
    let credential = request
        .extension::<Credential>()
        .and_then(|token| token.0.as_ref());
    let session = match gateway.authorize(channel, peer, credential) {
        Ok(session) => session,
        Err(Denial::Disabled) => return Response::new(StatusCode::NOT_FOUND),
        Err(Denial::Forbidden) => return Response::new(StatusCode::FORBIDDEN),
        Err(Denial::Unauthorized) => return Response::new(StatusCode::UNAUTHORIZED),
        Err(Denial::Busy) => {
            return Response::new(StatusCode::TOO_MANY_REQUESTS).with_header("retry-after", "1");
        }
    };
    if request.headers().contains_key(header::ORIGIN)
        || request.headers().contains_key(header::COOKIE)
    {
        return Response::new(StatusCode::FORBIDDEN);
    }
    if request.uri().query().is_some() {
        return Response::new(StatusCode::BAD_REQUEST);
    }
    let Some(upgrade) = request
        .extension::<Pending>()
        .and_then(|p| p.lock().ok()?.take())
    else {
        return Response::new(StatusCode::BAD_REQUEST);
    };
    let app = request.extension::<laravel::Application>().cloned();
    let catalog = request.extension::<Catalog>().cloned().unwrap_or_default();
    let request_id = request.id().unwrap_or_default().to_owned();
    let protocol = match request
        .headers()
        .get("x-notification-version")
        .map(http::HeaderValue::as_bytes)
    {
        Some(b"3") if gateway.threshold_delivery => NotificationProtocol::Thresholds,
        Some(b"2" | b"3") => NotificationProtocol::Receipts,
        _ => NotificationProtocol::Legacy,
    };
    let response = upgrade
        .max_message_size(Some(FRAME_LIMIT))
        .max_frame_size(Some(FRAME_LIMIT))
        .write_buffer_size(0)
        .max_write_buffer_size(2 * FRAME_LIMIT)
        .on_upgrade(move |socket| async move {
            if let Session::Metrics(session) = session {
                let reason = serve_metrics(socket, session, gateway.reader.clone(), catalog).await;
                tracing::info!(name: "wearbase.metrics.disconnected", %request_id, reason, "metrics reader disconnected");
                return;
            }
            let replaced = gateway.connect(channel);
            if let Session::Notification = session {
                if let Some(app) = app {
                    let reason = app
                        .scope(async move || serve_notifications(socket, replaced, protocol).await)
                        .await;
                    tracing::info!(name: "wearbase.notifications.disconnected", %request_id, reason, "notification subscriber disconnected");
                }
                return;
            }
            tracing::info!(name: "wearbase.agent.connected", %request_id, "agent connected");
            let connection = serve(
                socket,
                replaced,
                &request_id,
                gateway.reader.clone(),
                catalog,
                app.is_some(),
            );
            let reason = if let Some(app) = app {
                app.scope(async move || connection.await).await
            } else {
                connection.await
            };
            tracing::info!(name: "wearbase.agent.disconnected", %request_id, reason, "agent disconnected");
        });
    Response::from_http(response.map(Body::new))
}

// No application or dispatch handle. One in-flight query per read-only socket.
async fn serve_metrics(
    mut socket: WebSocket,
    session: MetricsSession,
    reader: Option<Arc<Reader>>,
    catalog: Catalog,
) -> &'static str {
    let expires = Instant::now() + Duration::from_secs(300);
    let mut idle = Instant::now() + Duration::from_secs(30);
    loop {
        let message = match tokio::time::timeout_at(idle.min(expires), socket.next()).await {
            Ok(Some(Ok(message))) => message,
            Ok(_) => return "disconnected",
            Err(_) => return close(&mut socket, 4408, "timeout").await,
        };
        let allowed = session.allow_frame();
        let text = match message {
            Message::Text(text) => text,
            Message::Close(_) => {
                let _ = timeout(Duration::from_secs(2), socket.flush()).await;
                return "closed";
            }
            Message::Ping(_) | Message::Pong(_) if allowed => continue,
            Message::Ping(_) | Message::Pong(_) => {
                return close(&mut socket, 4429, "rate_limited").await;
            }
            _ => return close(&mut socket, 1003, "text_only").await,
        };
        let query = serde_json::from_str::<Value>(&text)
            .ok()
            .filter(|frame| frame.get("kind").and_then(Value::as_str) == Some("metrics_query"))
            .and_then(|mut frame| Query::parse(&mut frame).ok());
        let reply = if allowed {
            match query {
                Some(query) => {
                    idle = Instant::now() + Duration::from_secs(30);
                    query.run(reader.clone(), catalog.clone()).await
                }
                None => Query::error("", "invalid_query"),
            }
        } else {
            let id = query.as_ref().map_or("", |q| q.request_id.as_str());
            Query::error(id, "rate_limited")
        };
        if !write(&mut socket, reply).await {
            return "write_failed";
        }
        if !allowed {
            return close(&mut socket, 4429, "rate_limited").await;
        }
    }
}

async fn write(socket: &mut WebSocket, frame: Value) -> bool {
    matches!(
        timeout(
            Duration::from_secs(5),
            socket.send(Message::Text(frame.to_string().into()))
        )
        .await,
        Ok(Ok(()))
    )
}

async fn close(socket: &mut WebSocket, code: u16, reason: &'static str) -> &'static str {
    let frame = CloseFrame {
        code: code.into(),
        reason: reason.into(),
    };
    let _ = timeout(Duration::from_secs(2), socket.close(Some(frame))).await;
    reason
}

async fn serve(
    mut socket: WebSocket,
    mut replaced: tokio::sync::oneshot::Receiver<()>,
    request_id: &str,
    reader: Option<Arc<Reader>>,
    catalog: Catalog,
    enabled: bool,
) -> &'static str {
    let mut jobs = Jobs::default();
    let mut tick = tokio::time::interval(Duration::from_secs(2));
    tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    let mut claims = futures_util::stream::FuturesUnordered::new();
    let mut queries = futures_util::stream::FuturesUnordered::new();
    let mut idle = Instant::now() + HEARTBEAT;
    loop {
        let Ok(mut probe) = Probe::new() else {
            return "unavailable";
        };
        if !write(&mut socket, probe.event()).await {
            return "write_failed";
        }
        let mut deadline = Instant::now() + PROBE_TIMEOUT;
        loop {
            tokio::select! {
                biased;
                _ = &mut replaced => return close(&mut socket, 4409, "replaced").await,
                () = sleep_until(idle) => return close(&mut socket, 4408, "idle").await,
                () = sleep_until(deadline) => {
                    if probe.outcome().is_none() {
                        return close(&mut socket, 4408, "probe_timeout").await;
                    }
                    break;
                }
                _=tick.tick(),if enabled && probe.outcome()==Some("succeeded") && jobs.available() && claims.is_empty()=>{
                    claims.push(timeout(Duration::from_secs(4),dispatch::claim()));
                }
                Some(result) = claims.next(), if !claims.is_empty() => {
                    tick.reset();
                    match result {
                        Ok(Ok(Some(event))) => {
                            jobs.started(&event);
                            if !write(&mut socket, event).await { return "write_failed"; }
                        }
                        Ok(Ok(None)) => {}
                        Ok(Err(_)) => tracing::warn!(name: "wearbase.incident.claim.failed", %request_id, "incident claim failed"),
                        Err(_) => tracing::warn!(name: "wearbase.incident.claim.timeout", %request_id, "incident claim timed out"),
                    }
                }
                Some(reply) = queries.next(), if !queries.is_empty() => {
                    if !write(&mut socket, reply).await { return "write_failed"; }
                }
                message = socket.next() => {
                    let Some(Ok(message)) = message else { return "disconnected" };
                    let text = match message {
                        Message::Text(text) => text,
                        Message::Close(_) => {
                            let _ = timeout(Duration::from_secs(2), socket.flush()).await;
                            return "closed";
                        }
                        Message::Ping(_) | Message::Pong(_) => continue,
                        _ => return close(&mut socket, 1003, "text_only").await,
                    };
                    if let Ok(mut value)=serde_json::from_str::<Value>(&text)
                        && value.get("kind").and_then(Value::as_str)==Some("metrics_query") {
                        let error=match Query::parse(&mut value){
                            Ok(query) if queries.is_empty()=> {
                                queries.push(query.run(reader.clone(),catalog.clone()));
                                continue;
                            }
                            Ok(query)=>Query::error(&query.request_id,"busy"),
                            Err(code)=>Query::error("",code),
                        };
                        if !write(&mut socket,error).await{return "write_failed";}
                        continue;
                    }
                    if enabled && let Some(reply)=jobs.receive(&text).await{
                        if !write(&mut socket,reply).await{return "write_failed";}
                        continue;
                    }
                    let pending = probe.outcome().is_none();
                    let reply = match probe.receive(&text) {
                        Ok(reply) => {
                            idle = Instant::now() + HEARTBEAT;
                            if pending && let Some(outcome) = probe.outcome() {
                                deadline = Instant::now() + PROBE_INTERVAL;
                                tracing::info!(name: "wearbase.agent.probe.completed", %request_id, event_id = %probe.id, outcome, "agent probe completed");
                            }
                            reply
                        }
                        Err(reason) => json!({"kind":"error", "event_id":probe.id, "error_message":reason}),
                    };
                    if !write(&mut socket, reply).await { return "write_failed"; }
                }
            }
        }
    }
}

#[derive(Default)]
struct Jobs {
    current: Option<(String, Instant)>,
    last: Option<String>,
}
impl Jobs {
    fn available(&self) -> bool {
        self.current
            .as_ref()
            .is_none_or(|(_, until)| Instant::now() >= *until)
    }
    fn started(&mut self, event: &Value) {
        if let Some(id) = event.get("event_id").and_then(Value::as_str) {
            self.current = Some((id.to_owned(), Instant::now() + Duration::from_secs(600)));
        }
    }
    async fn receive(&mut self, raw: &str) -> Option<Value> {
        let frame = serde_json::from_str::<Value>(raw).ok()?;
        let id = frame.get("event_id")?.as_str()?;
        let current = self
            .current
            .as_ref()
            .is_some_and(|(active, _)| active == id);
        if !current && self.last.as_deref() != Some(id) {
            return None;
        }
        if let Ok(Ok(done)) = timeout(Duration::from_secs(4), dispatch::receive(id, raw)).await {
            if current && done {
                self.last = Some(id.to_owned());
                self.current = None;
            }
            Some(json!({"kind":"accepted","event_id":id}))
        } else {
            Some(json!({"kind":"error","event_id":id,"error_message":"invalid_receipt"}))
        }
    }
}

// No diagnostic claim or metrics query path on this socket. An unconfirmed revision stays pending
// across reconnects.
#[derive(Clone, Copy, PartialEq, Eq)]
enum NotificationProtocol {
    Legacy,
    Receipts,
    Thresholds,
}

async fn next_threshold() -> anyhow::Result<Option<Value>> {
    crate::modules::observability::next_delivery()
        .await
        .map_err(|_| anyhow::anyhow!("threshold store unavailable"))
}

async fn next_frame(
    protocol: NotificationProtocol,
    threshold_first: bool,
) -> anyhow::Result<Option<Value>> {
    if protocol == NotificationProtocol::Thresholds
        && threshold_first
        && let Some(frame) = next_threshold().await?
    {
        return Ok(Some(frame));
    }
    let incident = dispatch::next_notification().await?;
    if incident.is_none() && protocol == NotificationProtocol::Thresholds && !threshold_first {
        return next_threshold().await;
    }
    Ok(incident)
}

struct Outstanding {
    id: String,
    revision: i64,
    threshold: bool,
}
impl Outstanding {
    fn receipt(&self, response: &Value, allow_nack: bool) -> Option<bool> {
        let (ack, nack) = if self.threshold {
            ("threshold_ack", "threshold_nack")
        } else {
            ("notification_ack", "notification_nack")
        };
        let matches =
            |kind: &str| response == &json!({"kind":kind,"id":self.id,"revision":self.revision});
        if matches(ack) {
            Some(false)
        } else if allow_nack && matches(nack) {
            Some(true)
        } else {
            None
        }
    }
    async fn finish(&self, failed: bool) -> anyhow::Result<()> {
        if self.threshold {
            crate::modules::observability::finish_delivery(&self.id, self.revision, failed)
                .await
                .map_err(|_| anyhow::anyhow!("threshold store unavailable"))?;
        } else if failed {
            dispatch::defer_notification(&self.id, self.revision).await?;
        } else {
            dispatch::delivered(&self.id, self.revision).await?;
        }
        Ok(())
    }
}

async fn serve_notifications(
    mut socket: WebSocket,
    mut replaced: tokio::sync::oneshot::Receiver<()>,
    protocol: NotificationProtocol,
) -> &'static str {
    let mut report_at = Instant::now();
    let mut poll = tokio::time::interval(Duration::from_secs(2));
    poll.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    let period = Duration::from_secs(20);
    let mut heartbeat = tokio::time::interval_at(Instant::now() + period, period);
    heartbeat.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    let notify_v2 = protocol != NotificationProtocol::Legacy;
    let mut threshold_first = false;
    let mut pending: Option<Outstanding> = None;
    let mut deadline = Instant::now() + HEARTBEAT;
    loop {
        tokio::select! {
            biased;
            _ = &mut replaced => return close(&mut socket, 4409, "replaced").await,
            () = sleep_until(deadline) => return close(&mut socket, 4408, "timeout").await,
            _ = heartbeat.tick() => {
                if !write(&mut socket, json!({"kind":"heartbeat"})).await { return "write_failed"; }
            }
            _ = poll.tick(), if pending.is_none() => {
                let next = timeout(Duration::from_secs(4), next_frame(protocol, threshold_first)).await;
                if notify_v2 && (Instant::now() >= report_at || matches!(next, Ok(Ok(Some(_))))) {
                    let Ok(Ok(status)) = timeout(Duration::from_secs(4), dispatch::notification_status()).await else {
                        return close(&mut socket, 1011, "unavailable").await;
                    };
                    if !write(&mut socket, status).await { return "write_failed"; }
                    report_at = Instant::now() + period;
                }
                match next {
                    Ok(Ok(Some(frame))) => {
                        let (Some(id), Some(revision)) = (
                            frame.get("id").and_then(Value::as_str),
                            frame.get("revision").and_then(Value::as_i64),
                        ) else { return "invalid_record"; };
                        let threshold = frame.get("kind").and_then(Value::as_str) == Some("threshold_notification");
                        threshold_first = !threshold;
                        pending = Some(Outstanding { id: id.to_owned(), revision, threshold });
                        if !write(&mut socket, frame).await { return "write_failed"; }
                        deadline = Instant::now() + HEARTBEAT;
                    }
                    Ok(Ok(None)) => {}
                    _ => return close(&mut socket, 1011, "unavailable").await,
                }
            }
            frame = socket.next() => {
                let Some(Ok(Message::Text(text))) = frame else { return "disconnected"; };
                let Ok(response) = serde_json::from_str::<Value>(&text) else {
                    return close(&mut socket, 4400, "invalid").await;
                };
                if response == json!({"kind":"heartbeat"}) {
                    if pending.is_none() { deadline = Instant::now() + HEARTBEAT; }
                    continue;
                }
                let Some(outstanding) = pending.take() else {
                    return close(&mut socket, 4400, "unexpected").await;
                };
                let Some(failed) = outstanding.receipt(&response,notify_v2) else {
                    return close(&mut socket, 4400, "invalid").await;
                };
                if !matches!(
                    timeout(Duration::from_secs(4), outstanding.finish(failed)).await,
                    Ok(Ok(()))
                ) {
                    return close(&mut socket, 1011, "unavailable").await;
                }
                deadline = Instant::now() + HEARTBEAT;
                report_at = Instant::now();
                poll.reset_immediately();
            }
        }
    }
}

#[cfg(test)]
mod receipt_tests {
    use super::*;
    #[test]
    fn test_should_bind_threshold_receipts_to_frame_type_and_attempt() {
        let pending = Outstanding {
            id: "2".into(),
            revision: 3,
            threshold: true,
        };
        let receipt = |kind: &str, rev: i64| {
            pending.receipt(&json!({"kind":kind,"id":"2","revision":rev}), true)
        };
        assert_eq!(receipt("threshold_ack", 3), Some(false));
        assert_eq!(receipt("threshold_nack", 3), Some(true));
        assert_eq!(receipt("threshold_ack", 2), None);
        assert_eq!(receipt("notification_ack", 3), None);
    }
}

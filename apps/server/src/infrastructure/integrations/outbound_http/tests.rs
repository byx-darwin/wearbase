use std::sync::{
    Arc,
    atomic::{AtomicUsize, Ordering},
};

use axum::{
    Router,
    body::Body as ServerBody,
    extract::{Request, State},
    http::{StatusCode, header},
    response::IntoResponse,
    routing::post,
};
use prost::Message;
use serde::{Deserialize, Serialize};
use tokio::{net::TcpListener, task::JoinHandle};
use tracing::instrument::WithSubscriber as _;

use super::{
    CallOptions, Client, ClientError, Operation, Protocol, Retry, Upstream, UpstreamSettings,
};

type TestResult = anyhow::Result<()>;

#[derive(Clone, PartialEq, Message)]
struct Item {
    #[prost(uint32, tag = "1")]
    id: u32,
}

#[derive(Debug, PartialEq, Deserialize, Serialize)]
struct JsonItem {
    id: u32,
}

struct Fixture {
    client: Client,
    attempts: Arc<AtomicUsize>,
    task: JoinHandle<std::io::Result<()>>,
}

impl Drop for Fixture {
    fn drop(&mut self) {
        self.task.abort();
    }
}

async fn fixture(failures: usize, protocol: Protocol) -> anyhow::Result<Fixture> {
    let attempts = Arc::new(AtomicUsize::new(0));
    let router = Router::new()
        .route(
            "/resource",
            post(
                |State((attempts, protocol, failures)): State<(
                    Arc<AtomicUsize>,
                    Protocol,
                    usize,
                )>,
                 request: Request| async move {
                    let count = attempts.fetch_add(1, Ordering::SeqCst);
                    if request
                        .headers()
                        .get(header::CONTENT_TYPE)
                        .and_then(|v| v.to_str().ok())
                        != Some(protocol.media_type())
                    {
                        return StatusCode::UNSUPPORTED_MEDIA_TYPE.into_response();
                    }
                    if count < failures {
                        return (
                            StatusCode::SERVICE_UNAVAILABLE,
                            [(header::CONTENT_TYPE, "text/html")],
                            "proxy unavailable",
                        )
                            .into_response();
                    }
                    let body = axum::body::to_bytes(request.into_body(), 1024).await;
                    let body = body.map_or_else(|_| ServerBody::empty(), ServerBody::from);
                    ([(header::CONTENT_TYPE, protocol.media_type())], body).into_response()
                },
            ),
        )
        .with_state((Arc::clone(&attempts), protocol, failures));
    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let upstream = Upstream::fixture("test", listener.local_addr()?, UpstreamSettings::default())?;
    let client = Client::new([upstream])?;
    let task = tokio::spawn(async move { axum::serve(listener, router).await });
    Ok(Fixture {
        client,
        attempts,
        task,
    })
}

#[tokio::test]
async fn test_should_send_json_for_at_most_three_attempts() -> TestResult {
    let fixture = fixture(2, Protocol::Json).await?;
    let operation = Operation::new("test", "echo", axum::http::Method::POST, &["resource"])?
        .retry(Retry::Idempotent);
    let item = JsonItem { id: 41 };
    let response: JsonItem = fixture
        .client
        .send_json(
            &operation,
            Some(&item),
            CallOptions {
                idempotency_key: Some("key-41"),
                ..CallOptions::default()
            },
        )
        .await?;
    assert_eq!(response, item);
    assert_eq!(fixture.attempts.load(Ordering::SeqCst), 3);
    Ok(())
}

#[tokio::test]
async fn test_should_resend_protobuf_and_stop_at_three_attempts() -> TestResult {
    let operation = Operation::new("test", "echo", axum::http::Method::POST, &["resource"])?
        .retry(Retry::Idempotent);
    let item = Item { id: 71 };

    let available = fixture(2, Protocol::Protobuf).await?;
    let response: Item = available
        .client
        .send_protobuf(
            &operation,
            Some(&item),
            Protocol::Protobuf,
            CallOptions {
                idempotency_key: Some("key-71"),
                ..CallOptions::default()
            },
        )
        .await?;
    assert_eq!(response, item);
    assert_eq!(available.attempts.load(Ordering::SeqCst), 3);

    let unavailable = fixture(usize::MAX, Protocol::Protobuf).await?;
    let response = unavailable
        .client
        .send_protobuf::<_, Item>(
            &operation,
            Some(&item),
            Protocol::Protobuf,
            CallOptions {
                idempotency_key: Some("key-71"),
                ..CallOptions::default()
            },
        )
        .await;
    assert!(matches!(
        response,
        Err(ClientError::Status {
            status: StatusCode::SERVICE_UNAVAILABLE,
            ..
        })
    ));
    assert_eq!(unavailable.attempts.load(Ordering::SeqCst), 3);
    Ok(())
}

#[tokio::test]
async fn test_should_send_a_write_once_by_default() -> TestResult {
    let fixture = fixture(1, Protocol::Json).await?;
    let operation = Operation::new("test", "write", axum::http::Method::POST, &["resource"])?;
    let response = fixture
        .client
        .send_json::<_, JsonItem>(
            &operation,
            Some(&JsonItem { id: 4 }),
            CallOptions::default(),
        )
        .await;
    assert!(matches!(
        response,
        Err(ClientError::Status {
            status: StatusCode::SERVICE_UNAVAILABLE,
            ..
        })
    ));
    assert_eq!(fixture.attempts.load(Ordering::SeqCst), 1);
    Ok(())
}

async fn raw_upstream(
    name: &str,
    reply: &'static [u8],
    settings: UpstreamSettings,
) -> anyhow::Result<(Upstream, JoinHandle<anyhow::Result<()>>)> {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let upstream = Upstream::fixture(name, listener.local_addr()?, settings)?;
    let task = tokio::spawn(async move {
        let (mut stream, _) = listener.accept().await?;
        let mut head = Vec::new();
        while !head.ends_with(b"\r\n\r\n") {
            anyhow::ensure!(head.len() < 8192, "fixture received oversized headers");
            head.push(stream.read_u8().await?);
        }
        stream.write_all(reply).await?;
        // Hold the connection open to exercise timeouts and early status handling.
        std::future::pending::<()>().await;
        Ok(())
    });
    Ok((upstream, task))
}

#[tokio::test]
async fn test_should_preserve_retry_after_without_waiting_for_error_body() -> TestResult {
    let reply =
        b"HTTP/1.1 503 Service Unavailable\r\nRetry-After: 30\r\nContent-Length: 2000000\r\n\r\n";
    let (upstream, task) = raw_upstream("test", reply, UpstreamSettings::default()).await?;
    let client = Client::new([upstream])?;
    let operation =
        Operation::new("test", "read", http::Method::GET, &["resource"])?.retry(Retry::ReadOnly);
    let response = tokio::time::timeout(
        std::time::Duration::from_secs(1),
        client.send_json::<_, JsonItem>(&operation, None::<&()>, CallOptions::default()),
    )
    .await?;
    task.abort();
    assert!(matches!(
        response,
        Err(ClientError::Status {
            status: StatusCode::SERVICE_UNAVAILABLE,
            retry_after: Some(super::RetryAfter::Seconds(30))
        })
    ));
    Ok(())
}

#[tokio::test]
async fn test_should_limit_a_chunked_success_response() -> TestResult {
    let reply = b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\n\r\n8\r\nabcdefgh\r\n8\r\nijklmnop\r\n";
    let settings = UpstreamSettings::default().with_body_limits(256, 15);
    let (upstream, task) = raw_upstream("test", reply, settings).await?;
    let client = Client::new([upstream])?;
    let operation = Operation::new("test", "read", http::Method::GET, &["resource"])?;
    let response = client
        .send_json::<_, JsonItem>(&operation, None::<&()>, CallOptions::default())
        .await;
    task.abort();
    assert!(matches!(response, Err(ClientError::ResponseTooLarge)));
    Ok(())
}

#[tokio::test]
async fn test_should_time_out_waiting_for_response_headers_before_the_total_deadline() -> TestResult
{
    let settings = UpstreamSettings {
        headers_timeout_ms: 100,
        attempt_timeout_ms: 3_000,
        total_timeout_ms: 3_000,
        ..UpstreamSettings::default()
    };
    let (upstream, task) = raw_upstream("test", b"", settings).await?;
    let client = Client::new([upstream])?;
    let operation = Operation::new("test", "read", http::Method::GET, &["resource"])?;
    let result = tokio::time::timeout(
        std::time::Duration::from_secs(1),
        client.send_json::<_, JsonItem>(&operation, None::<&()>, CallOptions::default()),
    )
    .await;
    task.abort();
    assert!(matches!(result, Ok(Err(ClientError::Timeout))));
    Ok(())
}

#[tokio::test]
async fn test_should_include_a_stalled_success_body_in_the_deadline() -> TestResult {
    let reply = b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 9\r\n\r\n{";
    let settings = UpstreamSettings {
        headers_timeout_ms: 100,
        attempt_timeout_ms: 200,
        total_timeout_ms: 250,
        ..UpstreamSettings::default()
    };
    let (upstream, task) = raw_upstream("test", reply, settings).await?;
    let client = Client::new([upstream])?;
    let operation = Operation::new("test", "read", http::Method::GET, &["resource"])?;
    let response = tokio::time::timeout(
        std::time::Duration::from_secs(2),
        client.send_json::<_, JsonItem>(&operation, None::<&()>, CallOptions::default()),
    )
    .await?;
    task.abort();
    assert!(matches!(response, Err(ClientError::Timeout)));
    Ok(())
}

#[tokio::test]
async fn test_should_keep_healthy_upstreams_available_while_one_is_delayed() -> TestResult {
    use std::time::Duration;

    use tokio::sync::Notify;

    let blocker = Arc::new(Notify::new());
    let router = Router::new().route(
        "/resource",
        axum::routing::get({
            let blocker = Arc::clone(&blocker);
            move || {
                let blocker = Arc::clone(&blocker);
                async move {
                    blocker.notify_one();
                    (StatusCode::TOO_MANY_REQUESTS, [(header::RETRY_AFTER, "2")])
                }
            }
        }),
    );
    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let slow = Upstream::fixture(
        "slow",
        listener.local_addr()?,
        UpstreamSettings {
            max_in_flight: 1,
            ..UpstreamSettings::default()
        },
    )?;
    let task = tokio::spawn(async move { axum::serve(listener, router).await });

    let ok =
        b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 8\r\n\r\n{\"id\":7}";
    let (healthy, healthy_task) = raw_upstream("healthy", ok, UpstreamSettings::default()).await?;
    let client = Client::new([slow, healthy])?;
    let slow_operation =
        Operation::new("slow", "read", http::Method::GET, &["resource"])?.retry(Retry::ReadOnly);
    let busy_operation = slow_operation.clone();
    let reader = client.clone();
    let pending = tokio::spawn(async move {
        reader
            .send_json::<_, JsonItem>(&slow_operation, None::<&()>, CallOptions::default())
            .await
    });
    tokio::time::timeout(Duration::from_secs(2), blocker.notified()).await?;

    let rejected = client
        .send_json::<_, JsonItem>(&busy_operation, None::<&()>, CallOptions::default())
        .await;
    assert!(matches!(rejected, Err(ClientError::Busy)));
    let operation = Operation::new("healthy", "read", http::Method::GET, &["resource"])?;
    let healthy: JsonItem = client
        .send_json(&operation, None::<&()>, CallOptions::default())
        .await?;
    assert_eq!(healthy.id, 7);

    pending.abort();
    task.abort();
    healthy_task.abort();
    Ok(())
}

#[test]
fn test_should_reject_mixed_public_and_private_dns_answers() -> TestResult {
    let permitted = "1.1.1.1:443".parse()?;
    let local = "[::ffff:127.0.0.1]:443".parse()?;
    assert_eq!(
        super::transport::checked_addresses([permitted])?,
        [permitted]
    );
    assert!(matches!(
        super::transport::checked_addresses([permitted, local]),
        Err(ClientError::Destination)
    ));
    Ok(())
}

#[cfg(unix)]
async fn openssl(directory: &std::path::Path, args: &[&str]) -> TestResult {
    let output = tokio::process::Command::new("openssl")
        .current_dir(directory)
        .args(args)
        .output()
        .await?;
    anyhow::ensure!(
        output.status.success(),
        "test certificate creation failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    Ok(())
}

#[cfg(unix)]
async fn tls_fixture() -> anyhow::Result<(volo::net::tls::ServerTlsConfig, Vec<u8>)> {
    let temporary = tempfile::tempdir()?;
    // Generate an ephemeral test CA and leaf, so no private keys live in the repository.
    tokio::fs::write(
        temporary.path().join("extensions.cnf"),
        r"
[req]
distinguished_name = dn
[dn]
[ca]
basicConstraints = critical, CA:TRUE
keyUsage = critical, keyCertSign, cRLSign
[server]
basicConstraints = critical, CA:FALSE
keyUsage = critical, digitalSignature, keyEncipherment
extendedKeyUsage = serverAuth
subjectAltName = DNS:origin.test
",
    )
    .await?;
    openssl(
        temporary.path(),
        &[
            "req",
            "-x509",
            "-newkey",
            "rsa:2048",
            "-nodes",
            "-days",
            "1",
            "-subj",
            "/CN=fixture CA",
            "-keyout",
            "ca.key",
            "-out",
            "ca.pem",
            "-config",
            "extensions.cnf",
            "-extensions",
            "ca",
        ],
    )
    .await?;
    openssl(
        temporary.path(),
        &[
            "req",
            "-newkey",
            "rsa:2048",
            "-nodes",
            "-subj",
            "/CN=origin.test",
            "-keyout",
            "server.key",
            "-out",
            "server.csr",
            "-config",
            "extensions.cnf",
        ],
    )
    .await?;
    openssl(
        temporary.path(),
        &[
            "x509",
            "-req",
            "-in",
            "server.csr",
            "-CA",
            "ca.pem",
            "-CAkey",
            "ca.key",
            "-CAcreateserial",
            "-days",
            "1",
            "-out",
            "server.pem",
            "-extfile",
            "extensions.cnf",
            "-extensions",
            "server",
        ],
    )
    .await?;

    let tls = volo::net::tls::ServerTlsConfig::from_pem(
        tokio::fs::read(temporary.path().join("server.pem")).await?,
        tokio::fs::read(temporary.path().join("server.key")).await?,
    )?;
    let ca = tokio::fs::read(temporary.path().join("ca.pem")).await?;
    Ok((tls, ca))
}

#[cfg(unix)]
#[tokio::test]
async fn test_should_pin_the_socket_and_verify_the_original_https_hostname() -> TestResult {
    use volo::net::DefaultIncoming;
    use volo_http::server::{
        Server,
        route::{Router as VoloRouter, get},
    };

    let (tls, ca) = tls_fixture().await?;
    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let address = listener.local_addr()?;
    let mut correct = Upstream::new(
        "correct",
        "https://origin.test",
        UpstreamSettings::default(),
    )?;
    correct.fixture = Some(address);
    correct.fixture_ca = Some(ca);
    let mut wrong = Upstream::new("wrong", "https://wrong.test", UpstreamSettings::default())?;
    wrong.fixture = Some(address);
    wrong.fixture_ca.clone_from(&correct.fixture_ca);
    let client = Client::new([correct, wrong])?;
    let server = Server::new(VoloRouter::new().route(
        "/resource",
        get(|| async { ([(header::CONTENT_TYPE, "application/json")], r#"{"id":7}"#) }),
    ))
    .tls_config(tls);
    let task = tokio::spawn(server.run(DefaultIncoming::from(listener)));

    let operation = Operation::new("correct", "read", http::Method::GET, &["resource"])?;
    let capture = Capture::default();
    let query = [
        ("access_token", "tls-token-canary"),
        ("code", "tls-code-canary"),
    ];
    let success = client
        .send_json::<(), JsonItem>(
            &operation,
            None,
            CallOptions {
                query: &query,
                ..CallOptions::default()
            },
        )
        .with_subscriber(capture.subscriber())
        .await;
    let operation =
        Operation::new("wrong", "read", http::Method::GET, &["resource"])?.retry(Retry::ReadOnly);
    let failure = client
        .send_json::<(), JsonItem>(
            &operation,
            None,
            CallOptions {
                query: &query,
                ..CallOptions::default()
            },
        )
        .with_subscriber(capture.subscriber())
        .await;
    task.abort();

    let logs = capture.logs();
    assert!(logs.contains("outbound HTTP attempt"));
    for private in [
        "origin.test",
        "wrong.test",
        "tls-token-canary",
        "tls-code-canary",
    ] {
        assert!(!logs.contains(private));
    }
    assert_eq!(success?.id, 7);
    assert!(matches!(failure, Err(ClientError::Transport)));
    Ok(())
}

use std::{
    io::{self, Write},
    sync::{Mutex, PoisonError},
};

#[derive(Clone, Default)]
pub(crate) struct Capture(Arc<Mutex<Vec<u8>>>);
impl Write for Capture {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        self.0
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .write(bytes)
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

impl Capture {
    pub(crate) fn logs(&self) -> String {
        String::from_utf8_lossy(&self.0.lock().unwrap_or_else(PoisonError::into_inner)).into_owned()
    }

    pub(crate) fn subscriber(&self) -> impl tracing::Subscriber + Send + Sync + 'static {
        use tracing_subscriber::layer::SubscriberExt as _;
        let writer = self.clone();
        tracing_subscriber::fmt()
            .without_time()
            .with_ansi(false)
            .with_max_level(tracing::Level::TRACE)
            .with_writer(move || writer.clone())
            .finish()
            .with(super::OutboundTransportFilter)
    }
}

#[test]
fn test_should_block_native_transport_diagnostics_at_trace_level() {
    let capture = Capture::default();
    tracing::subscriber::with_default(capture.subscriber(), || {
        tracing::debug!(target: "volo_http::client::transport::tls", "private-url");
        tracing::trace!(target: "hickory_resolver::lookup", "private-host");
        tracing::debug!(target: "volo::net::tls::rustls", "private-origin");
        tracing::trace!(target: "rustls::client::hs", "private-handshake");
        tracing::trace!("application trace retained");
    });
    let logs = capture.logs();
    assert!(logs.contains("application trace retained"));
    assert!(!logs.contains("private-"));
}

#[tokio::test]
async fn test_should_keep_query_and_authorization_out_of_timeout_logs() -> TestResult {
    let reply = b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 9\r\n\r\n{";
    let settings = UpstreamSettings {
        headers_timeout_ms: 100,
        attempt_timeout_ms: 200,
        total_timeout_ms: 250,
        ..UpstreamSettings::default()
    };
    let (upstream, task) = raw_upstream("test", reply, settings).await?;
    let client = Client::new([upstream])?;
    let operation = Operation::new("test", "read", http::Method::GET, &["resource"])?;
    let capture = Capture::default();
    let subscriber = capture.subscriber();
    let options = CallOptions {
        query: &[("code", "private-query-canary")],
        authorization: Some(&http::HeaderValue::from_static(
            "Bearer private-auth-canary",
        )),
        request_id: Some("request-7"),
        ..CallOptions::default()
    };
    let result = client
        .send_json::<_, JsonItem>(&operation, None::<&()>, options)
        .with_subscriber(subscriber)
        .await;
    task.abort();
    assert!(matches!(result, Err(ClientError::Timeout)));

    let bytes = capture.0.lock().unwrap_or_else(PoisonError::into_inner);
    let log = std::str::from_utf8(&bytes)?;
    assert!(log.contains("outbound HTTP attempt"));
    assert!(log.contains("request-7"));
    assert!(!log.contains("private-query-canary"));
    assert!(!log.contains("private-auth-canary"));
    Ok(())
}

#[tokio::test]
async fn test_should_log_malformed_success_as_a_decode_failure() -> TestResult {
    let reply =
        b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 5\r\n\r\nfalse";
    let (upstream, task) = raw_upstream("test", reply, UpstreamSettings::default()).await?;
    let client = Client::new([upstream])?;
    let operation =
        Operation::new("test", "read", http::Method::GET, &["resource"])?.retry(Retry::ReadOnly);
    let capture = Capture::default();
    let result = client
        .send_json::<_, JsonItem>(&operation, None::<&()>, CallOptions::default())
        .with_subscriber(capture.subscriber())
        .await;
    task.abort();
    assert!(matches!(result, Err(ClientError::Decode)));
    let bytes = capture.0.lock().unwrap_or_else(PoisonError::into_inner);
    let log = std::str::from_utf8(&bytes)?;
    assert!(log.contains("invalid_response"));
    assert!(log.contains("status=200"));
    assert!(!log.contains("outcome=\"success\""));
    Ok(())
}

#[test]
fn test_should_reject_an_upstream_limit_above_its_share() {
    assert!(matches!(
        Upstream::new(
            "single",
            "https://example.test",
            UpstreamSettings {
                max_in_flight: 5,
                ..UpstreamSettings::default()
            }
        ),
        Err(ClientError::Configuration)
    ));
}

#[tokio::test]
async fn test_should_try_again_after_a_clean_disconnect_before_headers() -> TestResult {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    let socket = TcpListener::bind("127.0.0.1:0").await?;
    let upstream = Upstream::fixture("test", socket.local_addr()?, UpstreamSettings::default())?;
    let task = tokio::spawn(async move {
        for index in 0..2 {
            let (mut stream, _) = socket.accept().await?;
            let mut head = Vec::new();
            while !head.ends_with(b"\r\n\r\n") {
                anyhow::ensure!(head.len() < 8192, "fixture received oversized headers");
                head.push(stream.read_u8().await?);
            }
            if index == 1 {
                stream.write_all(b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 8\r\n\r\n{\"id\":7}").await?;
            }
        }
        Ok::<_, anyhow::Error>(())
    });
    let client = Client::new([upstream])?;
    let operation =
        Operation::new("test", "read", http::Method::GET, &["resource"])?.retry(Retry::ReadOnly);
    let response = client
        .send_json::<_, JsonItem>(&operation, None::<&()>, CallOptions::default())
        .await;
    task.abort();
    assert_eq!(response?.id, 7);
    Ok(())
}

#[test]
fn test_should_reject_zero_attempt_timeout() {
    assert!(matches!(
        Upstream::new(
            "single",
            "https://example.test",
            UpstreamSettings {
                attempt_timeout_ms: 0,
                ..UpstreamSettings::default()
            }
        ),
        Err(ClientError::Configuration)
    ));
}

#[test]
fn test_should_reject_duplicate_upstream_aliases_from_environment() {
    let env = laravel::config::Env::from_iter([(
        "HTTP_CLIENT_UPSTREAMS",
        r#"{"directory":{"url":"https://first.example.test"},"directory":{"url":"https://second.example.test"}}"#,
    )]);
    assert!(matches!(
        Client::from_env(&env),
        Err(ClientError::Configuration)
    ));
}

#[cfg(unix)]
#[tokio::test]
async fn test_should_close_stalled_tls_handshake_after_request_timeout() -> TestResult {
    use tokio::{
        io::{AsyncReadExt, AsyncWriteExt},
        sync::oneshot,
        time::timeout,
    };

    let (tls, authority) = tls_fixture().await?;
    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let mut upstream = Upstream::new(
        "origin",
        "https://origin.test",
        UpstreamSettings {
            headers_timeout_ms: 1_000,
            ..UpstreamSettings::default()
        },
    )?;
    upstream.fixture = Some(listener.local_addr()?);
    upstream.fixture_ca = Some(authority);
    let client = Client::new([upstream])?;
    let operation = Operation::new("origin", "read", http::Method::GET, &["resource"])?;
    let (first_ready, start_second) = oneshot::channel();

    let server = async {
        let (stream, _) = listener.accept().await?;
        let mut first = tls.acceptor.accept(stream).await?;
        let mut head = Vec::new();
        while !head.ends_with(b"\r\n\r\n") {
            anyhow::ensure!(head.len() < 8192, "oversized fixture request");
            head.push(first.read_u8().await?);
        }
        first_ready
            .send(())
            .map_err(|()| anyhow::anyhow!("second request canceled"))?;

        let (mut stalled, _) = listener.accept().await?;
        assert_eq!(stalled.read_u8().await?, 22, "expected a TLS ClientHello");
        first
            .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n")
            .await?;
        first.flush().await?;
        // Keep the first socket open. Old Volo could reuse it and detach the stalled handshake.
        let mut remaining = Vec::new();
        stalled.read_to_end(&mut remaining).await?;
        Ok::<_, anyhow::Error>(())
    };
    let first = client.send_empty(&operation, CallOptions::default());
    let second = async {
        start_second.await?;
        Ok::<_, anyhow::Error>(client.send_empty(&operation, CallOptions::default()).await)
    };
    let (server, first, second) = timeout(std::time::Duration::from_secs(3), async {
        tokio::join!(server, first, second)
    })
    .await?;
    server?;
    first?;
    assert!(matches!(second?, Err(ClientError::Timeout)));
    Ok(())
}

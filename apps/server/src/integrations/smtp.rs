//! Implicit-TLS SMTP transport for test notifications.

mod message;

use std::{fmt, sync::Arc, time::Duration};

use data_encoding::BASE64;
use rustls::pki_types::ServerName;
use tokio::{
    io::{
        AsyncBufRead, AsyncBufReadExt, AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt,
        BufReader,
    },
    net::TcpStream,
    time::timeout,
};
use tokio_rustls::{TlsConnector, client::TlsStream};

use self::message::encode_message;
use super::{
    aws_sandbox::Rendered,
    http_client::{build_tls_config, resolve_public_addresses, try_permit},
};

const CONNECT_TIMEOUT: Duration = Duration::from_secs(3);
const TRANSACTION_TIMEOUT: Duration = Duration::from_secs(10);
const QUIT_TIMEOUT: Duration = Duration::from_millis(250);
const MAX_REPLY_LINE_BYTES: u64 = 512;
const MAX_REPLY_LINES: usize = 64;

/// Deployment-owned connection and envelope sender for implicit TLS SMTP.
pub(crate) struct SmtpConnection<'a> {
    pub(crate) host: &'a str,
    pub(crate) port: u16,
    pub(crate) username: &'a str,
    pub(crate) password: &'a str,
    pub(crate) sender: &'a str,
    pub(crate) sender_name: Option<&'a str>,
}

impl fmt::Debug for SmtpConnection<'_> {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("SmtpConnection")
            .finish_non_exhaustive()
    }
}

/// Classified transport outcome with no SMTP response text or message data.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum SmtpError {
    Rejected,
    Unavailable,
    InvalidMessage,
}

/// Accepts qualified ASCII DNS names, excluding IP literals and socket addresses.
pub(crate) fn valid_host(host: &str) -> bool {
    host.len() <= 253
        && host
            .rsplit_once('.')
            .is_some_and(|(_, tld)| tld.as_bytes().first().is_some_and(u8::is_ascii_alphabetic))
        && host.split('.').all(|label| {
            (1..=63).contains(&label.len())
                && !label.starts_with('-')
                && !label.ends_with('-')
                && label
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
        })
}

/// Accepts one ASCII dot-atom mailbox from the test-email address subset.
pub(crate) fn valid_address(address: &str) -> bool {
    address.len() <= 254
        && address.split_once('@').is_some_and(|(local, domain)| {
            local.len() <= 64
                && local.split('.').all(|atom| {
                    !atom.is_empty()
                        && atom.bytes().all(|byte| {
                            byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'+' | b'-')
                        })
                })
                && valid_host(domain)
        })
}

/// Sends a single message over implicit TLS and requires a positive DATA reply.
///
/// # Errors
///
/// Returns a classified error for an invalid message, unavailable transport,
/// or a server rejection. A missing DATA reply leaves delivery unconfirmed.
pub(crate) async fn send(
    connection: &SmtpConnection<'_>,
    target: &str,
    message: &Rendered<'_>,
    record_id: &str,
) -> Result<(), SmtpError> {
    if !valid_host(connection.host)
        || connection.port == 0
        || !valid_credential(connection.username, 256)
        || !valid_credential(connection.password, 512)
    {
        return Err(SmtpError::InvalidMessage);
    }
    let encoded = encode_message(connection, target, message, record_id)?;
    let _permit = try_permit().ok_or(SmtpError::Unavailable)?;
    let mut stream = timeout(CONNECT_TIMEOUT, connect(connection))
        .await
        .map_err(|_| SmtpError::Unavailable)??;
    let result = timeout(
        TRANSACTION_TIMEOUT,
        deliver(&mut stream, connection, target, &encoded),
    )
    .await
    .map_err(|_| SmtpError::Unavailable)?;
    if result != Err(SmtpError::Unavailable) {
        // The final DATA reply already determines the outcome.
        let _ = timeout(QUIT_TIMEOUT, async {
            stream.write_all(b"QUIT\r\n").await?;
            stream.flush().await
        })
        .await;
    }
    result
}

pub(super) fn valid_credential(value: &str, max: usize) -> bool {
    !value.is_empty() && value.len() <= max && !value.chars().any(char::is_control)
}

async fn connect(connection: &SmtpConnection<'_>) -> Result<TlsStream<TcpStream>, SmtpError> {
    let name =
        ServerName::try_from(connection.host.to_owned()).map_err(|_| SmtpError::Unavailable)?;
    let tls = build_tls_config().map_err(|_| SmtpError::Unavailable)?;
    let addresses = resolve_public_addresses(connection.host, connection.port)
        .await
        .map_err(|_| SmtpError::Unavailable)?;
    let tcp = TcpStream::connect(addresses.as_slice())
        .await
        .map_err(|_| SmtpError::Unavailable)?;
    TlsConnector::from(Arc::new(tls))
        .connect(name, tcp)
        .await
        .map_err(|_| SmtpError::Unavailable)
}

#[derive(Debug, Default)]
struct Reply {
    code: u16,
    plain: bool,
    login: bool,
}

impl Reply {
    fn require(&self, expected: &[u16]) -> Result<(), SmtpError> {
        if expected.contains(&self.code) {
            Ok(())
        } else if (400..600).contains(&self.code) {
            Err(SmtpError::Rejected)
        } else {
            Err(SmtpError::Unavailable)
        }
    }

    fn read_auth(&mut self, text: &[u8]) {
        let mut words = text.split(|&byte| byte == b' ');
        if words
            .next()
            .is_some_and(|word| word.eq_ignore_ascii_case(b"AUTH"))
        {
            for mechanism in words {
                self.plain |= mechanism.eq_ignore_ascii_case(b"PLAIN");
                self.login |= mechanism.eq_ignore_ascii_case(b"LOGIN");
            }
        }
    }
}

async fn read_reply(reader: &mut (impl AsyncBufRead + Unpin)) -> Result<Reply, SmtpError> {
    let mut reply = Reply::default();
    let mut line = Vec::new();
    for _ in 0..MAX_REPLY_LINES {
        line.clear();
        (&mut *reader)
            .take(MAX_REPLY_LINE_BYTES)
            .read_until(b'\n', &mut line)
            .await
            .map_err(|_| SmtpError::Unavailable)?;
        let Some(
            [
                hundreds @ b'2'..=b'5',
                tens @ b'0'..=b'9',
                ones @ b'0'..=b'9',
                rest @ ..,
            ],
        ) = line.strip_suffix(b"\r\n")
        else {
            return Err(SmtpError::Unavailable);
        };
        let code =
            u16::from(hundreds - b'0') * 100 + u16::from(tens - b'0') * 10 + u16::from(ones - b'0');
        if reply.code != 0 && reply.code != code {
            return Err(SmtpError::Unavailable);
        }
        reply.code = code;
        let (more, text) = match rest {
            [] => (false, &[][..]),
            [b' ', text @ ..] => (false, text),
            [b'-', text @ ..] => (true, text),
            _ => return Err(SmtpError::Unavailable),
        };
        if text
            .iter()
            .any(|&byte| byte < b' ' && byte != b'\t' || byte == 0x7f)
        {
            return Err(SmtpError::Unavailable);
        }
        reply.read_auth(text);
        if !more {
            return Ok(reply);
        }
    }
    Err(SmtpError::Unavailable)
}

async fn exchange(
    stream: &mut BufReader<impl AsyncRead + AsyncWrite + Unpin>,
    line: &str,
) -> Result<Reply, SmtpError> {
    let writer = stream.get_mut();
    writer
        .write_all(line.as_bytes())
        .await
        .map_err(|_| SmtpError::Unavailable)?;
    writer.flush().await.map_err(|_| SmtpError::Unavailable)?;
    read_reply(stream).await
}

async fn authenticate(
    stream: &mut BufReader<impl AsyncRead + AsyncWrite + Unpin>,
    reply: &Reply,
    connection: &SmtpConnection<'_>,
) -> Result<(), SmtpError> {
    if reply.plain {
        exchange(stream, "AUTH PLAIN\r\n").await?.require(&[334])?;
        let auth = format!("\0{}\0{}", connection.username, connection.password);
        exchange(stream, &format!("{}\r\n", BASE64.encode(auth.as_bytes())))
            .await?
            .require(&[235])
    } else if reply.login {
        exchange(stream, "AUTH LOGIN\r\n").await?.require(&[334])?;
        exchange(
            stream,
            &format!("{}\r\n", BASE64.encode(connection.username.as_bytes())),
        )
        .await?
        .require(&[334])?;
        exchange(
            stream,
            &format!("{}\r\n", BASE64.encode(connection.password.as_bytes())),
        )
        .await?
        .require(&[235])
    } else {
        Err(SmtpError::Unavailable)
    }
}

async fn deliver(
    stream: impl AsyncRead + AsyncWrite + Unpin,
    connection: &SmtpConnection<'_>,
    target: &str,
    message: &str,
) -> Result<(), SmtpError> {
    let mut stream = BufReader::new(stream);
    read_reply(&mut stream).await?.require(&[220])?;
    let extensions = exchange(&mut stream, "EHLO localhost\r\n").await?;
    extensions.require(&[250])?;
    authenticate(&mut stream, &extensions, connection).await?;
    exchange(
        &mut stream,
        &format!("MAIL FROM:<{}>\r\n", connection.sender),
    )
    .await?
    .require(&[250])?;
    exchange(&mut stream, &format!("RCPT TO:<{target}>\r\n"))
        .await?
        .require(&[250, 251])?;
    exchange(&mut stream, "DATA\r\n").await?.require(&[354])?;
    stream
        .get_mut()
        .write_all(message.as_bytes())
        .await
        .map_err(|_| SmtpError::Unavailable)?;
    exchange(&mut stream, ".\r\n").await?.require(&[250])
}

#[cfg(test)]
mod tests;

//! Offline SMTP fixtures operate on a duplex stream after the TLS handshake.

#![allow(clippy::expect_used, reason = "test fixture assertions")]

use std::time::Duration;

use tokio::{
    io::{
        AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader, BufWriter, DuplexStream, duplex,
    },
    time::timeout,
};

use super::{
    SmtpConnection, SmtpError, deliver, encode_message, read_reply, valid_address, valid_host,
};
use crate::integrations::aws_sandbox::Rendered;

const RECORD_ID: &str = "0123456789abcdef0123456789abcdef";
const TARGET: &str = "receiver+test@example.test";
const PROFILE: SmtpConnection<'static> = SmtpConnection {
    host: "smtp.example.test",
    port: 465,
    username: "user",
    password: "mock-secret",
    sender: "sender@example.test",
    sender_name: Some("运营"),
};

#[test]
fn test_should_allow_only_single_ascii_mailboxes_and_dns_hostnames() {
    assert!(valid_address(TARGET));
    assert!(valid_address("first.last_test-1@EXAMPLE.COM"));
    for invalid in [
        "",
        "Alice <alice@example.test>",
        "a@example.test,b@example.test",
        "a@example.test\r\n",
        ".a@example.test",
        "a..b@example.test",
        "a@127.0.0.1",
        "a@[::1]",
        "a@internal",
        "你好@example.test",
    ] {
        assert!(!valid_address(invalid));
    }
    assert!(valid_host("smtp.mail.example"));
    for invalid in [
        "localhost",
        "127.0.0.1",
        "127.1",
        "0x7f.0.0.1",
        "0x7f.0.0.0x01",
        "[::1]",
        "smtp.example.test:465",
        "https://smtp.example.test",
        "smtp..example.test",
        "smtp.example.test.",
    ] {
        assert!(!valid_host(invalid));
    }
}

#[test]
fn test_should_encode_utf8_headers_and_both_mime_alternatives() {
    let message = encode_message(
        &PROFILE,
        TARGET,
        &Rendered {
            subject: Some("邮件"),
            text: Some(".\r\n验证码"),
            html: Some("<p>验证码</p>"),
        },
        RECORD_ID,
    )
    .expect("valid message");
    assert!(message.contains("Subject: =?UTF-8?B?6YKu5Lu2?=\r\n"));
    assert!(message.contains("From: =?UTF-8?B?6L+Q6JCl?= <sender@example.test>\r\n"));
    assert!(message.contains("To: <receiver+test@example.test>\r\n"));
    assert!(message.contains("Message-ID: <0123456789abcdef0123456789abcdef@example.test>\r\n"));
    assert!(message.contains("Content-Type: multipart/alternative;"));
    assert!(message.contains("Content-Type: text/plain; charset=UTF-8\r\n"));
    assert!(message.contains("Content-Type: text/html; charset=UTF-8\r\n"));
    assert!(message.contains("Lg0K6aqM6K+B56CB\r\n"));
    assert!(message.contains("PHA+6aqM6K+B56CBPC9wPg==\r\n"));
    assert!(!message.contains("\r\n.\r\n"));
}

#[test]
fn test_should_reject_invalid_headers_and_oversize_messages() {
    let oversize = "a".repeat(32_769);
    for message in [
        Rendered {
            subject: Some("bad\r\nBcc: other@example.test"),
            text: Some("valid"),
            html: None,
        },
        Rendered {
            subject: Some("valid"),
            text: None,
            html: None,
        },
        Rendered {
            subject: Some("valid"),
            text: None,
            html: Some(&oversize),
        },
    ] {
        assert_eq!(
            encode_message(&PROFILE, TARGET, &message, RECORD_ID),
            Err(SmtpError::InvalidMessage),
        );
    }
}

async fn step(server: &mut BufReader<DuplexStream>, expected: &str, reply: &str) {
    let mut line = String::new();
    server.read_line(&mut line).await.expect("SMTP command");
    assert_eq!(line, expected);
    server
        .get_mut()
        .write_all(reply.as_bytes())
        .await
        .expect("SMTP reply");
}

async fn dialogue(server: DuplexStream, use_login: bool, delivery_reply: &str) {
    let mut server = BufReader::new(server);
    server
        .get_mut()
        .write_all(b"220 ready\r\n")
        .await
        .expect("greeting");
    if use_login {
        step(
            &mut server,
            "EHLO localhost\r\n",
            "250-mail.test\r\n250 AUTH LOGIN\r\n",
        )
        .await;
        step(&mut server, "AUTH LOGIN\r\n", "334 VXNlcm5hbWU6\r\n").await;
        step(&mut server, "dXNlcg==\r\n", "334 UGFzc3dvcmQ6\r\n").await;
        step(&mut server, "bW9jay1zZWNyZXQ=\r\n", "235 accepted\r\n").await;
    } else {
        step(
            &mut server,
            "EHLO localhost\r\n",
            "250-mail.test\r\n250-AUTH PLAIN LOGIN\r\n250 SIZE 100000\r\n",
        )
        .await;
        step(&mut server, "AUTH PLAIN\r\n", "334 \r\n").await;
        step(
            &mut server,
            "AHVzZXIAbW9jay1zZWNyZXQ=\r\n",
            "235 accepted\r\n",
        )
        .await;
    }
    step(
        &mut server,
        "MAIL FROM:<sender@example.test>\r\n",
        "250 sender accepted\r\n",
    )
    .await;
    step(
        &mut server,
        "RCPT TO:<receiver+test@example.test>\r\n",
        "250 recipient accepted\r\n",
    )
    .await;
    step(&mut server, "DATA\r\n", "354 send message\r\n").await;
    step(&mut server, "message\r\n", "").await;
    step(&mut server, ".\r\n", delivery_reply).await;
    if !delivery_reply.is_empty() {
        let mut trailing = Vec::new();
        server.read_to_end(&mut trailing).await.expect("TCP close");
        assert_eq!(trailing, [] as [u8; 0]);
    }
}

#[tokio::test]
async fn test_should_require_final_smtp_acceptance_and_support_plain_and_login() {
    for (use_login, reply, expected) in [
        (false, "250 queued\r\n", Ok(())),
        (true, "250 queued\r\n", Ok(())),
        (false, "550 rejected\r\n", Err(SmtpError::Rejected)),
        (false, "", Err(SmtpError::Unavailable)),
    ] {
        let (client, server) = duplex(2048);
        let (result, ()) = timeout(Duration::from_secs(2), async {
            tokio::join!(
                deliver(BufWriter::new(client), &PROFILE, TARGET, "message\r\n"),
                dialogue(server, use_login, reply),
            )
        })
        .await
        .expect("SMTP commands must be flushed before reading replies");
        assert_eq!(result, expected);
    }
}

#[tokio::test]
async fn test_should_bound_and_validate_smtp_reply_framing() {
    let long_line = format!("250 {}\r\n", "a".repeat(513));
    let too_many_lines = "250-more\r\n".repeat(65);
    for input in [
        "250-start\r\n550 reject\r\n",
        "250 accepted\n",
        "250",
        "250 accepted\0\r\n",
        "250+malformed\r\n",
        &long_line,
        &too_many_lines,
    ] {
        let mut input = BufReader::new(input.as_bytes());
        assert!(matches!(
            read_reply(&mut input).await,
            Err(SmtpError::Unavailable)
        ));
    }
}

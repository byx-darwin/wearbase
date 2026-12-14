//! Shared TLS, DNS and concurrency boundary for test-provider traffic.

use std::{
    io,
    net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr},
    sync::Arc,
    time::Duration,
};

use reqwest::{
    Client,
    dns::{Addrs, Name, Resolve, Resolving},
    redirect, retry,
};
use rustls::{ClientConfig, crypto::aws_lc_rs};
use rustls_platform_verifier::BuilderVerifierExt;
use tokio::{
    net::lookup_host,
    sync::{Semaphore, SemaphorePermit},
};

const DNS_LIMIT: usize = 64;
const MAX_OUTBOUND_OPERATIONS: usize = 16;
static OUTBOUND_OPERATIONS: Semaphore = Semaphore::const_new(MAX_OUTBOUND_OPERATIONS);

/// Builds a client with the platform trust store and an explicit AWS-LC provider.
pub(crate) fn build_client() -> anyhow::Result<Client> {
    Ok(Client::builder()
        .tls_backend_preconfigured(build_tls_config()?)
        .https_only(true)
        .no_proxy()
        .redirect(redirect::Policy::none())
        .retry(retry::never())
        .connect_timeout(Duration::from_secs(3))
        .timeout(Duration::from_secs(10))
        .dns_resolver(Arc::new(ProviderDns))
        .build()?)
}

/// Uses the platform trust store and an explicit AWS-LC crypto provider.
pub(crate) fn build_tls_config() -> anyhow::Result<ClientConfig> {
    Ok(
        ClientConfig::builder_with_provider(Arc::new(aws_lc_rs::default_provider()))
            .with_safe_default_protocol_versions()?
            .with_platform_verifier()?
            .with_no_client_auth(),
    )
}

/// Reserves a slot for a whole outbound operation without an unbounded wait queue.
pub(crate) fn try_permit() -> Option<SemaphorePermit<'static>> {
    OUTBOUND_OPERATIONS.try_acquire().ok()
}

#[derive(Debug)]
struct ProviderDns;

impl Resolve for ProviderDns {
    fn resolve(&self, name: Name) -> Resolving {
        Box::pin(async move {
            let host = name.as_str();
            if !trusted_domain(host) {
                return Err(unsafe_destination());
            }
            // Reqwest connects using these exact addresses and still uses the
            // original hostname for SNI and certificate verification.
            Ok(Box::new(resolve_public_addresses(host, 0).await?.into_iter()) as Addrs)
        })
    }
}

fn trusted_domain(host: &str) -> bool {
    if matches!(host, "dysmsapi.aliyuncs.com" | "sms.tencentcloudapi.com") {
        return true;
    }
    if let Some((service, region)) = host
        .strip_suffix(".amazonaws.com")
        .and_then(|name| name.split_once('.'))
    {
        return matches!(service, "sms-voice" | "email" | "sqs") && provider_label(region);
    }
    host.strip_suffix(".aliyuncs.com")
        .and_then(|name| name.split_once(".oss-"))
        .or_else(|| {
            host.strip_suffix(".myqcloud.com")
                .and_then(|name| name.split_once(".cos."))
        })
        .is_some_and(|(bucket, region)| provider_label(bucket) && provider_label(region))
}

fn provider_label(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 63
        && !value.starts_with('-')
        && !value.ends_with('-')
        && value
            .bytes()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-')
}

fn unsafe_destination() -> Box<dyn std::error::Error + Send + Sync> {
    Box::new(io::Error::new(
        io::ErrorKind::PermissionDenied,
        "test provider address is unavailable",
    ))
}

/// Resolves once and returns only a fully validated set of public destinations.
pub(super) async fn resolve_public_addresses(
    host: &str,
    port: u16,
) -> Result<Vec<SocketAddr>, Box<dyn std::error::Error + Send + Sync>> {
    checked_addresses(lookup_host((host, port)).await?)
}

fn checked_addresses(
    addresses: impl IntoIterator<Item = SocketAddr>,
) -> Result<Vec<SocketAddr>, Box<dyn std::error::Error + Send + Sync>> {
    let mut safe = Vec::new();
    for address in addresses {
        if safe.len() == DNS_LIMIT
            || matches!(address, SocketAddr::V6(address) if address.scope_id() != 0)
            || !public_address(address.ip())
        {
            return Err(unsafe_destination());
        }
        safe.push(address);
    }
    if safe.is_empty() {
        return Err(unsafe_destination());
    }
    Ok(safe)
}

fn public_address(address: IpAddr) -> bool {
    match address {
        IpAddr::V4(address) => public_ipv4(address),
        IpAddr::V6(address) => address
            .to_ipv4_mapped()
            .map_or_else(|| public_ipv6(address), public_ipv4),
    }
}

fn public_ipv4(address: Ipv4Addr) -> bool {
    // IANA special-purpose IPv4 ranges, multicast and reserved space.
    !matches!(
        address.octets(),
        [0 | 10 | 127 | 224..=255, ..]
            | [100, 64..=127, ..]
            | [169, 254, ..]
            | [172, 16..=31, ..]
            | [192, 0, 0 | 2, _]
            | [192, 88, 99, _]
            | [192, 168, ..]
            | [198, 18 | 19, ..]
            | [198, 51, 100, _]
            | [203, 0, 113, _]
    )
}

fn public_ipv6(address: Ipv6Addr) -> bool {
    // IPv6 global-unicast space, excluding assignment and transition ranges.
    let [prefix, second, ..] = address.segments();
    (0x2000..=0x3fff).contains(&prefix)
        && !matches!(prefix, 0x2002 | 0x3ffe | 0x3fff)
        && !(prefix == 0x2001 && (second <= 0x01ff || second == 0x0db8))
}

#[cfg(test)]
mod tests {
    #![allow(clippy::expect_used, reason = "test fixture assertions")]

    use super::{DNS_LIMIT, checked_addresses, public_address, trusted_domain};

    #[test]
    fn test_should_reject_local_reserved_and_transition_addresses() {
        for blocked in [
            "0.0.0.0",
            "10.0.0.1",
            "100.64.0.1",
            "127.0.0.1",
            "169.254.169.254",
            "172.16.0.1",
            "192.0.0.8",
            "192.0.2.1",
            "192.88.99.1",
            "192.168.0.1",
            "198.18.0.1",
            "198.51.100.1",
            "203.0.113.1",
            "224.0.0.1",
            "240.0.0.1",
            "255.255.255.255",
            "::",
            "::1",
            "fc00::1",
            "fe80::1",
            "ff02::1",
            "::ffff:127.0.0.1",
            "::ffff:10.0.0.1",
            "64:ff9b::a00:1",
            "2001:db8::1",
            "2001:10::1",
            "2002:a00:1::1",
            "3fff::1",
        ] {
            assert!(
                !public_address(blocked.parse().expect("valid fixture address")),
                "{blocked}"
            );
        }
        for allowed in ["1.1.1.1", "8.8.8.8", "2606:4700::1111", "::ffff:1.1.1.1"] {
            assert!(
                public_address(allowed.parse().expect("valid fixture address")),
                "{allowed}"
            );
        }
    }

    #[test]
    fn test_should_pin_only_the_validated_dns_answer() {
        let first = "203.1.1.20:0".parse().expect("valid fixture address");
        let second = "[2a03:2880:f102:83:face:b00c:0:25de]:0"
            .parse()
            .expect("valid fixture address");
        let local = "127.0.0.1:0".parse().expect("valid fixture address");
        assert!(checked_addresses([]).is_err());
        assert!(checked_addresses([first, local]).is_err());
        assert!(checked_addresses(std::iter::repeat_n(first, DNS_LIMIT + 1)).is_err());
        assert_eq!(
            checked_addresses([first, second]).expect("public fixture addresses"),
            [first, second]
        );
        assert!(trusted_domain("sqs.us-east-1.amazonaws.com"));
        assert!(trusted_domain("dysmsapi.aliyuncs.com"));
        assert!(trusted_domain("sms.tencentcloudapi.com"));
        assert!(!trusted_domain("dysmsapi.aliyuncs.com.example.test"));
        assert!(!trusted_domain("other.tencentcloudapi.com"));
        assert!(trusted_domain("test.oss-cn-hangzhou.aliyuncs.com"));
        assert!(trusted_domain(
            "test-1234543210.cos.ap-beijing.myqcloud.com"
        ));
        assert!(!trusted_domain("unrelated.us-east-1.amazonaws.com"));
        assert!(!trusted_domain("test.aliyuncs.com"));
        assert!(!trusted_domain("sqs.us-east-1.amazonaws.com.example.test"));
        assert!(!trusted_domain("notsqsamazonaws.com"));
    }
}

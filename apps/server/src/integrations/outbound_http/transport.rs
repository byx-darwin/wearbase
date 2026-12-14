use std::{error::Error, fmt, io, net::SocketAddr};

use bytes::{Bytes, BytesMut};
use http::{
    HeaderMap, HeaderValue, Method, Request, Response, StatusCode, Uri, Version,
    header::{ACCEPT, AUTHORIZATION, CONTENT_LENGTH, CONTENT_TYPE, RETRY_AFTER},
};
use http_body_util::BodyExt;
use motore::service::Service;
use tokio::{net::lookup_host, sync::Semaphore};
use url::Url;
use volo::{client::Apply, context::Context};
use volo_http::{
    body::Body,
    client::{Client as VoloClient, Target, dns::DnsResolver},
    context::ClientContext,
};

use super::{
    CallOptions, ClientError, Protocol, RetryAfter, Upstream, UpstreamSettings,
    config::public_address, identifier,
};

const MAX_DNS_RESULTS: usize = 64;
// Include the scheme in addition to WearBase's maximum 4 KiB Feishu token.
const MAX_AUTHORIZATION_BYTES: usize = 4096 + "Bearer ".len();

pub(super) struct Endpoint {
    pub(super) base: Url,
    pub(super) settings: UpstreamSettings,
    pub(super) permits: Semaphore,
    client: VoloClient,
    #[cfg(test)]
    fixture: Option<SocketAddr>,
}

impl fmt::Debug for Endpoint {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.debug_struct("Endpoint").finish_non_exhaustive()
    }
}

impl Endpoint {
    pub(super) fn new(upstream: Upstream) -> Result<Self, ClientError> {
        // Volo's builder initializes its default resolver and panics on invalid system DNS.
        let resolver = DnsResolver::try_default().map_err(|_| ClientError::Configuration)?;
        let builder = VoloClient::builder().discover(resolver);
        #[cfg(test)]
        let builder = {
            let mut builder = builder;
            if let Some(pem) = upstream.fixture_ca {
                let tls = volo::net::tls::TlsConnector::builder()
                    .add_pem(pem)
                    .build()
                    .map_err(|_| ClientError::Configuration)?;
                builder.set_tls_config(tls);
            }
            builder
        };
        let client = builder.build().map_err(|_| ClientError::Configuration)?;
        Ok(Self {
            base: upstream.base,
            settings: upstream.settings,
            permits: Semaphore::new(upstream.settings.max_in_flight),
            client,
            #[cfg(test)]
            fixture: upstream.fixture,
        })
    }

    async fn address(&self, attempt: usize) -> Result<SocketAddr, ClientError> {
        #[cfg(test)]
        if let Some(address) = self.fixture {
            return Ok(address);
        }
        let hostname = self.base.host_str().ok_or(ClientError::Configuration)?;
        let port = self
            .base
            .port_or_known_default()
            .ok_or(ClientError::Configuration)?;
        // A fully qualified name avoids applying the OS DNS search suffixes.
        let answers = lookup_host((format!("{hostname}."), port))
            .await
            .map_err(|error| transport_error(&error))?;
        let answers = checked_addresses(answers)?;
        answers
            .get((attempt - 1) % answers.len())
            .copied()
            .ok_or(ClientError::Destination)
    }

    pub(super) async fn request(
        &self,
        outbound: &OutboundRequest,
        attempt: usize,
    ) -> Result<Response<Body>, ClientError> {
        let address = self.address(attempt).await?;
        let mut context = ClientContext::new();
        Target::from_uri(&outbound.uri)
            .and_then(|target| target.apply(&mut context))
            .map_err(|_| ClientError::InvalidRequest)?;
        // A numeric peer bypasses Volo's DNS while its service name remains the original TLS host.
        context
            .rpc_info_mut()
            .callee_mut()
            .set_address(address.into());

        let mut request = Request::new(Body::from(outbound.body.clone()));
        *request.uri_mut() = outbound.uri.clone();
        *request.method_mut() = outbound.method.clone();
        *request.version_mut() = Version::HTTP_11;
        request.headers_mut().clone_from(&outbound.headers);
        self.client
            .call(&mut context, request)
            .await
            .map_err(|error| transport_error(&error))
    }

    pub(super) async fn read_response(
        &self,
        outbound: &OutboundRequest,
        response: Response<Body>,
        mislabeled_json_status: Option<StatusCode>,
    ) -> Result<Bytes, ClientError> {
        let mislabeled_json_status =
            mislabeled_json_status.filter(|_| outbound.protocol == Some(Protocol::Json));
        let (parts, mut body) = response.into_parts();
        if !parts.status.is_success()
            || mislabeled_json_status.is_some_and(|status| parts.status != status)
        {
            return Err(ClientError::Status {
                status: parts.status,
                retry_after: parts.headers.get(RETRY_AFTER).and_then(RetryAfter::parse),
            });
        }

        let limit = self.settings.response_bytes;
        if let Some(protocol) = outbound.protocol {
            let actual = parts
                .headers
                .get(CONTENT_TYPE)
                .and_then(|value| value.to_str().ok())
                .and_then(|value| value.split(';').next())
                .map(str::trim);
            if mislabeled_json_status.is_none()
                && !actual.is_some_and(|value| value.eq_ignore_ascii_case(protocol.media_type()))
            {
                return Err(ClientError::MediaType);
            }
            if parts
                .headers
                .get(CONTENT_LENGTH)
                .and_then(|value| value.to_str().ok())
                .and_then(|value| value.parse::<usize>().ok())
                .is_some_and(|length| length > limit)
            {
                return Err(ClientError::ResponseTooLarge);
            }
        }

        let mut data = BytesMut::new();
        while let Some(frame) = body.frame().await {
            let frame = frame.map_err(|error| transport_error(&*error))?;
            if let Ok(chunk) = frame.into_data() {
                if chunk.len() > limit.saturating_sub(data.len()) {
                    return Err(ClientError::ResponseTooLarge);
                }
                data.extend_from_slice(&chunk);
            }
        }
        if outbound.protocol.is_none() && !data.is_empty() {
            return Err(ClientError::Decode);
        }
        Ok(data.freeze())
    }
}

pub(super) fn checked_addresses(
    addresses: impl IntoIterator<Item = SocketAddr>,
) -> Result<Vec<SocketAddr>, ClientError> {
    let mut approved = Vec::new();
    for address in addresses {
        if approved.len() == MAX_DNS_RESULTS
            || matches!(address, SocketAddr::V6(address) if address.scope_id() != 0)
            || !public_address(address.ip())
        {
            return Err(ClientError::Destination);
        }
        approved.push(address);
    }
    if approved.is_empty() {
        return Err(ClientError::Destination);
    }
    Ok(approved)
}

pub(super) struct OutboundRequest {
    uri: Uri,
    method: Method,
    headers: HeaderMap,
    body: Bytes,
    protocol: Option<Protocol>,
}

impl OutboundRequest {
    pub(super) fn new(
        url: &Url,
        method: Method,
        body: Option<Bytes>,
        protocol: Option<Protocol>,
        settings: UpstreamSettings,
        options: CallOptions<'_>,
    ) -> Result<Self, ClientError> {
        if body
            .as_ref()
            .is_some_and(|body| body.len() > settings.request_bytes)
        {
            return Err(ClientError::RequestTooLarge);
        }
        let mut headers = HeaderMap::new();
        if let Some(protocol) = protocol {
            let media = HeaderValue::from_static(protocol.media_type());
            headers.insert(ACCEPT, media.clone());
            if body.is_some() {
                headers.insert(CONTENT_TYPE, media);
            }
        }
        if let Some(value) = options.authorization {
            if value.as_bytes().len() > MAX_AUTHORIZATION_BYTES {
                return Err(ClientError::InvalidRequest);
            }
            let mut header = value.clone();
            header.set_sensitive(true);
            headers.insert(AUTHORIZATION, header);
        }
        if let Some(key) = options.idempotency_key {
            if !identifier(key) {
                return Err(ClientError::InvalidRequest);
            }
            let mut header = HeaderValue::from_str(key).map_err(|_| ClientError::InvalidRequest)?;
            header.set_sensitive(true);
            headers.insert("idempotency-key", header);
        }
        if let Some(request_id) = options
            .request_id
            .filter(|value| settings.forward_request_id && identifier(value))
        {
            headers.insert(
                "x-request-id",
                HeaderValue::from_str(request_id).map_err(|_| ClientError::InvalidRequest)?,
            );
        }
        if let Some(traceparent) = options
            .traceparent
            .filter(|value| settings.forward_traceparent && valid_traceparent(value))
        {
            headers.insert(
                "traceparent",
                HeaderValue::from_str(traceparent).map_err(|_| ClientError::InvalidRequest)?,
            );
        }
        Ok(Self {
            uri: url
                .as_str()
                .parse()
                .map_err(|_| ClientError::InvalidRequest)?,
            method,
            headers,
            body: body.unwrap_or_default(),
            protocol,
        })
    }
}

fn valid_traceparent(value: &str) -> bool {
    fn valid_hex(value: &str, len: usize) -> bool {
        value.len() == len
            && value
                .bytes()
                .all(|byte| byte.is_ascii_digit() || matches!(byte, b'a'..=b'f'))
    }
    let mut parts = value.split('-');
    parts.next() == Some("00")
        && parts
            .next()
            .is_some_and(|trace| valid_hex(trace, 32) && trace.bytes().any(|byte| byte != b'0'))
        && parts
            .next()
            .is_some_and(|parent| valid_hex(parent, 16) && parent.bytes().any(|byte| byte != b'0'))
        && parts.next().is_some_and(|flags| valid_hex(flags, 2))
        && parts.next().is_none()
}

fn transport_error(error: &(dyn Error + 'static)) -> ClientError {
    let mut current = Some(error);
    while let Some(error) = current {
        if error
            .downcast_ref::<hyper::Error>()
            .is_some_and(|source| source.is_closed() || source.is_incomplete_message())
        {
            return ClientError::TemporaryTransport;
        }
        // TLS certificate errors surface as invalid data and are deliberately excluded.
        if error.downcast_ref::<io::Error>().is_some_and(|source| {
            matches!(
                source.kind(),
                io::ErrorKind::ConnectionReset
                    | io::ErrorKind::ConnectionAborted
                    | io::ErrorKind::ConnectionRefused
                    | io::ErrorKind::TimedOut
            )
        }) {
            return ClientError::TemporaryTransport;
        }
        current = error.source();
    }
    ClientError::Transport
}

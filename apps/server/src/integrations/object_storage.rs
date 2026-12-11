//! Signed, prefix-scoped requests to Alibaba Cloud OSS and Tencent Cloud COS.

use std::{borrow::Cow, collections::BTreeMap, fmt};

use data_encoding::HEXLOWER;
use hmac::{Hmac, KeyInit, Mac};
use reqwest::{
    Client, Method, RequestBuilder, Response, StatusCode,
    header::{AUTHORIZATION, HeaderValue},
};
use sha1::Sha1;
use sha2::{Digest, Sha256};
use time::{OffsetDateTime, UtcOffset};

use super::http_client;

/// Maximum size of one test object, for both uploads and downloads.
pub(crate) const MAX_OBJECT_BYTES: usize = 64 * 1024;
pub(crate) const MAX_PREFIX_BYTES: usize = 512;
const MAX_KEY_BYTES: usize = 850;

type RequestHeaders<'a> = BTreeMap<&'static str, Cow<'a, str>>;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ObjectVendor {
    Oss,
    Cos,
}

/// Trusted deployment metadata and credentials for one private test space.
pub(crate) struct ObjectSpace<'a> {
    pub(crate) vendor: ObjectVendor,
    pub(crate) bucket: &'a str,
    pub(crate) region: &'a str,
    pub(crate) prefix: &'a str,
    pub(crate) access_key_id: &'a str,
    pub(crate) secret_access_key: &'a str,
    pub(crate) session_token: Option<&'a str>,
}

impl fmt::Debug for ObjectSpace<'_> {
    fn fmt(&self, output: &mut fmt::Formatter<'_>) -> fmt::Result {
        output
            .debug_struct("ObjectSpace")
            .field("vendor", &self.vendor)
            .field("region", &self.region)
            .finish_non_exhaustive()
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ObjectError {
    InvalidTarget,
    Rejected,
    Unavailable,
    TooLarge,
}

#[derive(Debug, Clone, Copy)]
pub(super) enum ObjectField {
    Region,
    Bucket,
    Prefix,
    AccessKeyId,
    SecretAccessKey,
    SessionToken,
}

impl ObjectSpace<'_> {
    /// Validates the profile before signing a request.
    pub(crate) fn validate(&self) -> Result<(), ObjectError> {
        if self.invalid_field().is_some() {
            return Err(ObjectError::InvalidTarget);
        }
        Ok(())
    }

    pub(super) fn invalid_field(&self) -> Option<ObjectField> {
        if !dns_label(self.region, 3, 32) {
            return Some(ObjectField::Region);
        }
        if !self.vendor.valid_bucket(self.bucket) {
            return Some(ObjectField::Bucket);
        }
        if !relative_path(self.prefix()) || self.prefix.len() > MAX_PREFIX_BYTES {
            return Some(ObjectField::Prefix);
        }
        if self.access_key_id.is_empty()
            || self.access_key_id.len() > 128
            || !self
                .access_key_id
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
        {
            return Some(ObjectField::AccessKeyId);
        }
        if self.secret_access_key.is_empty()
            || self.secret_access_key.len() > 256
            || !self
                .secret_access_key
                .bytes()
                .all(|byte| byte.is_ascii_graphic())
        {
            return Some(ObjectField::SecretAccessKey);
        }
        if self.session_token.is_some_and(|token| {
            token.is_empty()
                || token.len() > 8_192
                || !token.bytes().all(|byte| byte.is_ascii_graphic())
        }) {
            return Some(ObjectField::SessionToken);
        }
        None
    }

    /// Checks that the caller supplied only a relative key in the test prefix.
    pub(crate) fn validate_key(&self, key: &str) -> Result<(), ObjectError> {
        if !relative_path(key)
            || self
                .prefix()
                .len()
                .saturating_add(1)
                .saturating_add(key.len())
                > MAX_KEY_BYTES
        {
            return Err(ObjectError::InvalidTarget);
        }
        Ok(())
    }

    fn prefix(&self) -> &str {
        self.prefix.strip_suffix('/').unwrap_or(self.prefix)
    }

    fn host(&self) -> String {
        match self.vendor {
            ObjectVendor::Oss => format!("{}.oss-{}.aliyuncs.com", self.bucket, self.region),
            ObjectVendor::Cos => format!("{}.cos.{}.myqcloud.com", self.bucket, self.region),
        }
    }
}

impl ObjectVendor {
    pub(crate) fn valid_bucket(self, bucket: &str) -> bool {
        match self {
            Self::Oss => dns_label(bucket, 3, 63),
            Self::Cos => bucket.rsplit_once('-').is_some_and(|(name, app_id)| {
                dns_label(name, 1, 51)
                    && (1..=12).contains(&app_id.len())
                    && app_id.bytes().all(|byte| byte.is_ascii_digit())
            }),
        }
    }
}

pub(crate) fn dns_label(value: &str, minimum: usize, maximum: usize) -> bool {
    (minimum..=maximum).contains(&value.len())
        && !value.starts_with('-')
        && !value.ends_with('-')
        && value
            .bytes()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-')
}

pub(crate) fn relative_path(value: &str) -> bool {
    value.split('/').all(|segment| {
        !matches!(segment, "" | "." | "..")
            && segment
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'-'))
    })
}

#[derive(Clone, Copy)]
enum ObjectOperation {
    Put,
    Get,
}

impl ObjectOperation {
    fn method(self) -> Method {
        match self {
            Self::Put => Method::PUT,
            Self::Get => Method::GET,
        }
    }

    fn attach_upload_headers(self, headers: &mut RequestHeaders<'_>, vendor: ObjectVendor) {
        if matches!(self, Self::Put) {
            headers.insert("content-type", Cow::Borrowed("application/octet-stream"));
            headers.insert(
                match vendor {
                    ObjectVendor::Oss => "x-oss-forbid-overwrite",
                    ObjectVendor::Cos => "x-cos-forbid-overwrite",
                },
                Cow::Borrowed("true"),
            );
        }
    }
}

/// HTTP client for official storage endpoints, without redirects or retry.
#[derive(Debug, Clone)]
pub(crate) struct ObjectStorageClient(Client);

impl ObjectStorageClient {
    pub(crate) fn new() -> anyhow::Result<Self> {
        http_client::build_client().map(Self)
    }

    pub(crate) async fn put(
        &self,
        space: &ObjectSpace<'_>,
        key: &str,
        body: &[u8],
        now: OffsetDateTime,
    ) -> Result<(), ObjectError> {
        if body.len() > MAX_OBJECT_BYTES {
            return Err(ObjectError::TooLarge);
        }
        let request = self.signed_request(space, key, ObjectOperation::Put, now)?;
        let _permit = http_client::try_permit().ok_or(ObjectError::Unavailable)?;
        send(request.body(body.to_vec())).await?;
        Ok(())
    }

    pub(crate) async fn get(
        &self,
        space: &ObjectSpace<'_>,
        key: &str,
        now: OffsetDateTime,
    ) -> Result<Vec<u8>, ObjectError> {
        let request = self.signed_request(space, key, ObjectOperation::Get, now)?;
        let _permit = http_client::try_permit().ok_or(ObjectError::Unavailable)?;
        let mut response = send(request).await?;
        let length = response.content_length().unwrap_or(0);
        if length > MAX_OBJECT_BYTES as u64 {
            return Err(ObjectError::TooLarge);
        }
        let capacity = usize::try_from(length).map_err(|_| ObjectError::TooLarge)?;
        let mut result = Vec::with_capacity(capacity);
        while let Some(chunk) = response
            .chunk()
            .await
            .map_err(|_| ObjectError::Unavailable)?
        {
            if chunk.len() > MAX_OBJECT_BYTES - result.len() {
                return Err(ObjectError::TooLarge);
            }
            result.extend_from_slice(&chunk);
        }
        Ok(result)
    }

    fn signed_request(
        &self,
        space: &ObjectSpace<'_>,
        key: &str,
        operation: ObjectOperation,
        now: OffsetDateTime,
    ) -> Result<RequestBuilder, ObjectError> {
        space.validate()?;
        space.validate_key(key)?;
        let host = space.host();
        let path = format!("/{}/{key}", space.prefix());
        let method = operation.method();
        let request = self
            .0
            .request(method.clone(), format!("https://{host}{path}"));
        let mut headers = BTreeMap::from([("host", Cow::Owned(host))]);
        operation.attach_upload_headers(&mut headers, space.vendor);
        match space.vendor {
            ObjectVendor::Oss => sign_oss(space, &method, &path, headers, now, request),
            ObjectVendor::Cos => sign_cos(space, &method, &path, headers, now, request),
        }
    }
}

async fn send(request: RequestBuilder) -> Result<Response, ObjectError> {
    let response = request.send().await.map_err(|_| ObjectError::Unavailable)?;
    match response.status() {
        StatusCode::OK => Ok(response),
        StatusCode::PAYLOAD_TOO_LARGE => Err(ObjectError::TooLarge),
        StatusCode::TOO_MANY_REQUESTS => Err(ObjectError::Unavailable),
        status if status.is_client_error() => Err(ObjectError::Rejected),
        _ => Err(ObjectError::Unavailable),
    }
}

fn apply_headers(
    request: RequestBuilder,
    headers: RequestHeaders<'_>,
    authorization: &str,
) -> Result<RequestBuilder, ObjectError> {
    let mut value = HeaderValue::from_str(authorization).map_err(|_| ObjectError::InvalidTarget)?;
    value.set_sensitive(true);
    let mut request = request.header(AUTHORIZATION, value);
    for (name, raw) in headers {
        let mut value = HeaderValue::from_str(&raw).map_err(|_| ObjectError::InvalidTarget)?;
        value.set_sensitive(name.ends_with("-security-token"));
        request = request.header(name, value);
    }
    Ok(request)
}

// https://www.alibabacloud.com/help/en/oss/developer-reference/recommend-to-use-signature-version-4
fn sign_oss<'a>(
    space: &ObjectSpace<'a>,
    method: &Method,
    path: &str,
    mut headers: RequestHeaders<'a>,
    now: OffsetDateTime,
    request: RequestBuilder,
) -> Result<RequestBuilder, ObjectError> {
    const PAYLOAD: &str = "UNSIGNED-PAYLOAD";
    let now = now.to_offset(UtcOffset::UTC);
    if !(0..=9_999).contains(&now.year()) {
        return Err(ObjectError::InvalidTarget);
    }
    let date = format!(
        "{:04}{:02}{:02}",
        now.year(),
        u8::from(now.month()),
        now.day()
    );
    let timestamp = format!(
        "{date}T{:02}{:02}{:02}Z",
        now.hour(),
        now.minute(),
        now.second()
    );
    headers.insert("x-oss-content-sha256", Cow::Borrowed(PAYLOAD));
    headers.insert("x-oss-date", Cow::Owned(timestamp.clone()));
    if let Some(token) = space.session_token {
        headers.insert("x-oss-security-token", Cow::Borrowed(token));
    }
    let mut canonical_headers = String::new();
    for (name, value) in &headers {
        canonical_headers.push_str(name);
        canonical_headers.push(':');
        canonical_headers.push_str(value.trim());
        canonical_headers.push('\n');
    }
    // The bucket is part of the canonical path even on a virtual-hosted endpoint.
    let bucket = space.bucket;
    let canonical = format!("{method}\n/{bucket}{path}\n\n{canonical_headers}\nhost\n{PAYLOAD}");
    let scope = format!("{date}/{}/oss/aliyun_v4_request", space.region);
    let hash = HEXLOWER.encode(&Sha256::digest(canonical));
    let to_sign = format!("OSS4-HMAC-SHA256\n{timestamp}\n{scope}\n{hash}");
    let mut initial = b"aliyun_v4".to_vec();
    initial.extend_from_slice(space.secret_access_key.as_bytes());
    let date_key = sha256_hmac(&initial, &date)?;
    let region_key = sha256_hmac(&date_key, space.region)?;
    let service_key = sha256_hmac(&region_key, "oss")?;
    let signing_key = sha256_hmac(&service_key, "aliyun_v4_request")?;
    let signature = HEXLOWER.encode(&sha256_hmac(&signing_key, &to_sign)?);
    let access_key = space.access_key_id;
    let authorization = format!(
        "OSS4-HMAC-SHA256 \
         Credential={access_key}/{scope},AdditionalHeaders=host,Signature={signature}"
    );
    apply_headers(request, headers, &authorization)
}

// https://cloud.tencent.com/document/api/436/7778
fn sign_cos<'a>(
    space: &ObjectSpace<'a>,
    method: &Method,
    path: &str,
    mut headers: RequestHeaders<'a>,
    now: OffsetDateTime,
    request: RequestBuilder,
) -> Result<RequestBuilder, ObjectError> {
    let now = now.unix_timestamp();
    let key_time = format!("{};{}", now.saturating_sub(30), now.saturating_add(300));
    if let Some(token) = space.session_token {
        headers.insert("x-cos-security-token", Cow::Borrowed(token));
    }
    let header_names = headers.keys().copied().collect::<Vec<_>>().join(";");
    let canonical_headers = headers
        .iter()
        .map(|(name, value)| format!("{name}={}", encode_header_value(value.trim())))
        .collect::<Vec<_>>()
        .join("&");
    let method = method.as_str().to_ascii_lowercase();
    let canonical = format!("{method}\n{path}\n\n{canonical_headers}\n");
    let hash = HEXLOWER.encode(&Sha1::digest(canonical));
    let to_sign = format!("sha1\n{key_time}\n{hash}\n");
    // COS uses the hex representation of the first MAC as the next key.
    let signing_key = sha1_hmac_hex(space.secret_access_key.as_bytes(), &key_time)?;
    let signature = sha1_hmac_hex(signing_key.as_bytes(), &to_sign)?;
    let access_key = space.access_key_id;
    let authorization = format!(
        "q-sign-algorithm=sha1&q-ak={access_key}&q-sign-time={key_time}&q-key-time={key_time}&\
         q-header-list={header_names}&q-url-param-list=&q-signature={signature}"
    );
    apply_headers(request, headers, &authorization)
}

fn sha256_hmac(key: &[u8], input: &str) -> Result<[u8; 32], ObjectError> {
    let mut mac = Hmac::<Sha256>::new_from_slice(key).map_err(|_| ObjectError::InvalidTarget)?;
    mac.update(input.as_bytes());
    Ok(mac.finalize().into_bytes().into())
}

fn sha1_hmac_hex(key: &[u8], input: &str) -> Result<String, ObjectError> {
    let mut mac = Hmac::<Sha1>::new_from_slice(key).map_err(|_| ObjectError::InvalidTarget)?;
    mac.update(input.as_bytes());
    Ok(HEXLOWER.encode(&mac.finalize().into_bytes()))
}

fn hex_digit(nibble: u8) -> char {
    char::from(if nibble < 10 {
        b'0' + nibble
    } else {
        b'A' + nibble - 10
    })
}

fn encode_header_value(value: &str) -> String {
    let mut encoded = String::with_capacity(value.len());
    for byte in value.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~') {
            encoded.push(char::from(byte));
        } else {
            encoded.push('%');
            encoded.push(hex_digit(byte >> 4));
            encoded.push(hex_digit(byte & 0x0f));
        }
    }
    encoded
}

#[cfg(test)]
mod tests;

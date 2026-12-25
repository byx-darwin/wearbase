#![allow(clippy::unwrap_used, reason = "test fixture assertions")]

use super::*;

const FIXED_TIME: i64 = 1_744_353_684;
const KEY: &str = "smoke/hello.txt";

fn fixture(vendor: ObjectVendor) -> ObjectSpace<'static> {
    let (bucket, region) = match vendor {
        ObjectVendor::Oss => ("examplebucket", "cn-hangzhou"),
        ObjectVendor::Cos => ("examplebucket-1250000000", "ap-beijing"),
    };
    ObjectSpace {
        vendor,
        bucket,
        region,
        prefix: "wearbase-test/",
        access_key_id: "demo-key-id",
        secret_access_key: "demo-secret",
        session_token: Some("session-demo=="),
    }
}

#[test]
fn test_should_sign_oss_put_with_bucket_in_canonical_path() {
    let client = ObjectStorageClient::new().unwrap();
    let request = client
        .signed_request(
            &fixture(ObjectVendor::Oss),
            KEY,
            ObjectOperation::Put,
            OffsetDateTime::from_unix_timestamp(FIXED_TIME).unwrap(),
        )
        .unwrap()
        .build()
        .unwrap();
    assert_eq!(request.method(), Method::PUT);
    assert_eq!(
        request.url().as_str(),
        "https://examplebucket.oss-cn-hangzhou.aliyuncs.com/wearbase-test/smoke/hello.txt"
    );
    assert_eq!(request.headers()["x-oss-forbid-overwrite"], "true");
    assert_eq!(
        request.headers()["x-oss-content-sha256"],
        "UNSIGNED-PAYLOAD"
    );
    assert!(request.headers()["x-oss-security-token"].is_sensitive());
    assert!(request.headers()[AUTHORIZATION].is_sensitive());
    assert_eq!(
        request.headers()[AUTHORIZATION],
        concat!(
            "OSS4-HMAC-SHA256 Credential=demo-key-id/20250411/cn-hangzhou/oss/aliyun_v4_request,",
            "AdditionalHeaders=host,\
             Signature=a90123a0957ee3e8a6c57f0bb376852065037acafbe3f2dd59f66c13e951059b"
        )
    );
}

#[test]
fn test_should_sign_cos_get_with_encoded_headers_and_hex_intermediate_key() {
    let client = ObjectStorageClient::new().unwrap();
    let request = client
        .signed_request(
            &fixture(ObjectVendor::Cos),
            KEY,
            ObjectOperation::Get,
            OffsetDateTime::from_unix_timestamp(FIXED_TIME).unwrap(),
        )
        .unwrap()
        .build()
        .unwrap();
    assert_eq!(request.method(), Method::GET);
    assert_eq!(
        request.url().as_str(),
        "https://examplebucket-1250000000.cos.ap-beijing.myqcloud.com/wearbase-test/smoke/hello.txt"
    );
    assert!(request.headers()["x-cos-security-token"].is_sensitive());
    assert_eq!(
        request.headers()[AUTHORIZATION],
        concat!(
            "q-sign-algorithm=sha1&q-ak=demo-key-id&q-sign-time=1744353654;1744353984&",
            "q-key-time=1744353654;1744353984&q-header-list=host;x-cos-security-token&",
            "q-url-param-list=&q-signature=e90242faad0a4e9330d7c68ae5d2d3a83bc0a031"
        )
    );
}

#[test]
fn test_should_refuse_hosts_paths_or_credentials_outside_policy() {
    let mut space = fixture(ObjectVendor::Oss);
    assert!(space.validate().is_ok());
    assert!(space.validate_key("hello.txt").is_ok());
    for key in [
        "",
        "/hello.txt",
        "../hello.txt",
        "nested/../hello.txt",
        "nested//hello.txt",
        "nested/./hello.txt",
        "nested/%2e%2e/hello.txt",
        "hello.txt?query",
        "hello.txt#fragment",
        "hello\\world.txt",
    ] {
        assert_eq!(space.validate_key(key), Err(ObjectError::InvalidTarget));
    }
    space.region = "cn-hangzhou.aliyuncs.com#";
    assert_eq!(space.validate(), Err(ObjectError::InvalidTarget));
    space = fixture(ObjectVendor::Cos);
    space.prefix = "wearbase-test/../";
    assert_eq!(space.validate(), Err(ObjectError::InvalidTarget));
    space.prefix = "wearbase-test//";
    assert_eq!(space.validate(), Err(ObjectError::InvalidTarget));
    space = fixture(ObjectVendor::Cos);
    space.session_token = Some("token\r\nHost: example.org");
    assert_eq!(space.validate(), Err(ObjectError::InvalidTarget));
    assert!(!format!("{space:?}").contains("demo-secret"));
    assert!(!format!("{space:?}").contains("demo-key-id"));
    assert!(!format!("{space:?}").contains("example.org"));
}

#[tokio::test]
async fn test_should_reject_oversized_uploads_before_network_access() {
    let client = ObjectStorageClient::new().unwrap();
    let payload = vec![b'x'; MAX_OBJECT_BYTES + 1];
    assert_eq!(
        client
            .put(
                &fixture(ObjectVendor::Oss),
                KEY,
                &payload,
                OffsetDateTime::UNIX_EPOCH
            )
            .await,
        Err(ObjectError::TooLarge)
    );
}

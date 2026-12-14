//! Test integration profiles and the external integration boundary.

pub(crate) mod aws_sandbox;
pub(crate) mod domestic_sms;
mod http_client;
pub(crate) mod traceway;
pub(crate) use http_client::build_tls_config;
mod managed_storage;
pub(crate) mod object_storage;
pub mod outbound_http;
pub(crate) mod smtp;
pub(crate) mod smtp_profiles;

use std::{
    collections::{HashMap, hash_map::Entry},
    fmt,
    sync::Mutex,
};

use anyhow::{Result, bail, ensure};
use data_encoding::HEXLOWER;
use laravel::config::Env;
use reqwest::Client;
use secrecy::{ExposeSecret, SecretString};
use serde::Deserialize;
use time::OffsetDateTime;

pub(crate) const MANAGED_CONNECTION_REF: &str = "console-managed";
use self::{
    aws_sandbox::{
        Rendered, SandboxClient, SandboxConnection, SandboxError, SandboxEvent, SandboxKind,
        SandboxOutcome,
    },
    domestic_sms::SmsProfile,
    object_storage::{
        MAX_OBJECT_BYTES, MAX_PREFIX_BYTES, ObjectError, ObjectSpace, ObjectStorageClient,
        ObjectVendor,
    },
};
use crate::{
    domain::{
        ApiError,
        integration::{IntegrationFamily, invalid},
    },
    proto::admin::v1::IntegrationProvider,
};

const DEFAULT_RETENTION_DAYS: i64 = 90;
const PROFILE_KEY: &str = "WEARBASE_INTEGRATION_PROFILES";
const FIXTURE_KEY: &str = "WEARBASE_INTEGRATION_FIXTURES";
const MAX_FIXTURE_OBJECTS: usize = 128;
const MAX_FIXTURE_EVENTS: usize = 256;

#[derive(Debug)]
pub(crate) struct IntegrationRuntime {
    profiles: Vec<IntegrationProfile>,
    storage: Option<ObjectStorageClient>,
    sandbox: Option<SandboxClient>,
    domestic_sms: Option<Client>,
    staging: bool,
    fixtures: Option<Mutex<FixtureState>>,
    digest_key: Option<SecretString>,
    storage_retention: i64,
    notification_retention: i64,
}

impl Default for IntegrationRuntime {
    fn default() -> Self {
        Self {
            profiles: Vec::new(),
            storage: None,
            sandbox: None,
            domestic_sms: None,
            staging: false,
            fixtures: None,
            digest_key: None,
            storage_retention: DEFAULT_RETENTION_DAYS,
            notification_retention: DEFAULT_RETENTION_DAYS,
        }
    }
}

pub(crate) struct IntegrationProfile {
    pub(crate) provider: IntegrationProvider,
    pub(crate) alias: String,
    region: String,
    credentials: ProfileCredentials,
    parameters: ProfileParameters,
}

impl fmt::Debug for IntegrationProfile {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("IntegrationProfile")
            .field("provider", &self.provider)
            .field("alias", &self.alias)
            .finish_non_exhaustive()
    }
}

struct ProfileCredentials {
    access_key_id: SecretString,
    secret_access_key: SecretString,
    session_token: Option<SecretString>,
}

enum ProfileParameters {
    Storage {
        vendor: ObjectVendor,
        bucket: String,
        prefix: String,
    },
    Notification {
        kind: SandboxKind,
        sender: String,
        configuration_set: String,
        queue_url: String,
    },
    DomesticSms(SmsProfile),
    Smtp(smtp_profiles::SmtpProfile),
}

impl IntegrationProfile {
    pub(crate) fn validate_key(&self, key: &str) -> Result<(), ObjectError> {
        self.object_space()?.validate_key(key)
    }

    fn object_space(&self) -> Result<ObjectSpace<'_>, ObjectError> {
        let ProfileParameters::Storage {
            vendor,
            bucket,
            prefix,
        } = &self.parameters
        else {
            return Err(ObjectError::InvalidTarget);
        };
        Ok(ObjectSpace {
            vendor: *vendor,
            bucket,
            region: &self.region,
            prefix,
            access_key_id: self.credentials.access_key_id.expose_secret(),
            secret_access_key: self.credentials.secret_access_key.expose_secret(),
            session_token: self
                .credentials
                .session_token
                .as_ref()
                .map(ExposeSecret::expose_secret),
        })
    }

    fn sandbox_connection(&self) -> Result<SandboxConnection<'_>, SandboxError> {
        let ProfileParameters::Notification {
            kind,
            sender,
            configuration_set,
            queue_url,
        } = &self.parameters
        else {
            return Err(SandboxError::InvalidTarget);
        };
        Ok(SandboxConnection {
            kind: *kind,
            region: &self.region,
            access_key_id: self.credentials.access_key_id.expose_secret(),
            secret_access_key: self.credentials.secret_access_key.expose_secret(),
            session_token: self
                .credentials
                .session_token
                .as_ref()
                .map(ExposeSecret::expose_secret),
            sender,
            configuration_set,
            queue_url,
        })
    }

    fn result_queue(&self) -> Option<&str> {
        match &self.parameters {
            ProfileParameters::Storage { .. }
            | ProfileParameters::DomesticSms(_)
            | ProfileParameters::Smtp(_) => None,
            ProfileParameters::Notification { queue_url, .. } => Some(queue_url),
        }
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct ProfileInput {
    provider: String,
    credential_ref: String,
    #[serde(default)]
    region: String,
    bucket: Option<String>,
    object_prefix: Option<String>,
    sender: Option<String>,
    configuration_set: Option<String>,
    queue_url: Option<String>,
    sign_name: Option<String>,
    sdk_app_id: Option<String>,
    allowed_test_numbers: Option<Vec<String>>,
    smtp_host: Option<String>,
    smtp_port: Option<u16>,
    sender_name: Option<String>,
    allowed_test_emails: Option<Vec<String>>,
}

impl ProfileInput {
    fn into_profile(self, env: &Env) -> Result<IntegrationProfile> {
        let provider = IntegrationProvider::from_str_name(&self.provider)
            .filter(|provider| *provider != IntegrationProvider::Unspecified)
            .ok_or_else(|| anyhow::anyhow!("unknown integration provider"))?;
        if provider == IntegrationProvider::Smtp {
            return self.into_smtp_profile(env);
        }
        ensure!(
            self.smtp_host.is_none()
                && self.smtp_port.is_none()
                && self.sender_name.is_none()
                && self.allowed_test_emails.is_none(),
            "SMTP fields cannot configure other providers"
        );
        if provider.is_domestic_sms() {
            ensure!(
                env.get::<String>("APP_ENV").as_deref() == Some("staging"),
                "real domestic SMS profiles require APP_ENV=staging"
            );
        } else {
            ensure!(
                self.sign_name.is_none()
                    && self.sdk_app_id.is_none()
                    && self.allowed_test_numbers.is_none(),
                "domestic SMS fields cannot configure other providers"
            );
        }
        let alias = self.credential_ref;
        ensure!(valid_alias(&alias), "invalid integration credentialRef");
        let credentials = parse_credentials(env, &alias)?;
        let region = self.region;
        ensure!(
            (3..=32).contains(&region.len())
                && region
                    .bytes()
                    .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-')
                && !region.starts_with('-')
                && !region.ends_with('-'),
            "invalid integration region"
        );
        let parameters = match provider {
            IntegrationProvider::Oss | IntegrationProvider::Cos => {
                ensure!(
                    self.sender.is_none()
                        && self.configuration_set.is_none()
                        && self.queue_url.is_none(),
                    "notification fields cannot configure a storage provider"
                );
                ProfileParameters::Storage {
                    vendor: if provider == IntegrationProvider::Oss {
                        ObjectVendor::Oss
                    } else {
                        ObjectVendor::Cos
                    },
                    bucket: required(self.bucket, "bucket", 63)?,
                    prefix: required(self.object_prefix, "objectPrefix", MAX_PREFIX_BYTES)?,
                }
            }
            IntegrationProvider::AliyunSms | IntegrationProvider::TencentSms => {
                ensure!(
                    self.bucket.is_none()
                        && self.object_prefix.is_none()
                        && self.sender.is_none()
                        && self.configuration_set.is_none()
                        && self.queue_url.is_none(),
                    "domestic SMS profiles cannot use storage or queue fields"
                );
                ProfileParameters::DomesticSms(SmsProfile::from_input(
                    provider,
                    self.sign_name,
                    self.sdk_app_id,
                    self.allowed_test_numbers,
                    &credentials,
                )?)
            }
            IntegrationProvider::AwsSms | IntegrationProvider::AmazonSes => {
                bail!("AWS SMS and SES profiles have been retired")
            }
            IntegrationProvider::Smtp | IntegrationProvider::Unspecified => {
                bail!("invalid integration provider")
            }
        };
        let profile = IntegrationProfile {
            provider,
            alias,
            region,
            credentials,
            parameters,
        };
        if let Ok(space) = profile.object_space() {
            space
                .validate()
                .map_err(|_| anyhow::anyhow!("invalid object storage integration profile"))?;
        }
        Ok(profile)
    }
}

fn required(value: Option<String>, field: &str, max: usize) -> Result<String> {
    value
        .filter(|value| {
            !value.is_empty() && value.len() <= max && value.bytes().all(|b| b.is_ascii_graphic())
        })
        .ok_or_else(|| anyhow::anyhow!("invalid or missing integration field {field}"))
}

fn valid_alias(alias: &str) -> bool {
    (1..=48).contains(&alias.len())
        && alias
            .as_bytes()
            .first()
            .is_some_and(u8::is_ascii_alphanumeric)
        && alias
            .bytes()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'_')
}

fn parse_credentials(env: &Env, alias: &str) -> Result<ProfileCredentials> {
    let key_prefix = format!("WEARBASE_INTEGRATION_{}", alias.to_ascii_uppercase());
    let load = |name, max| -> Result<String> {
        required(
            env.get::<String>(&format!("{key_prefix}_{name}")),
            name,
            max,
        )
    };
    let session_token = env
        .get::<String>(&format!("{key_prefix}_SESSION_TOKEN"))
        .map(|value| required(Some(value), "SESSION_TOKEN", 8_192).map(SecretString::from))
        .transpose()?;
    Ok(ProfileCredentials {
        access_key_id: SecretString::from(load("ACCESS_KEY_ID", 128)?),
        secret_access_key: SecretString::from(load("SECRET_ACCESS_KEY", 256)?),
        session_token,
    })
}

fn retention(env: &Env, variable: &str) -> Result<i64> {
    match env.get::<String>(variable) {
        None => Ok(DEFAULT_RETENTION_DAYS),
        Some(value) => value
            .parse::<i64>()
            .ok()
            .filter(|days| (1..=365).contains(days))
            .ok_or_else(|| anyhow::anyhow!("{variable} must be an integer from 1 through 365")),
    }
}

impl IntegrationRuntime {
    pub(crate) fn sms_test_key(&self) -> Option<&str> {
        self.fixtures.as_ref()?;
        self.digest_key()
    }

    pub(crate) fn digest_key(&self) -> Option<&str> {
        self.digest_key.as_ref().map(ExposeSecret::expose_secret)
    }

    #[cfg(test)]
    pub(crate) fn read_delivered_sms_test_code(&self, challenge_id: &str) -> Option<SecretString> {
        let mut fixtures = self.fixtures.as_ref()?.lock().ok()?;
        fixtures.sms_test_codes.remove(challenge_id)
    }

    pub(crate) fn from_env(env: &Env) -> Result<Self> {
        let mut runtime = Self {
            digest_key: env
                .get::<String>("APP_KEY")
                .filter(|key| !key.is_empty())
                .map(SecretString::from),
            storage_retention: retention(env, "STORAGE_RESULT_RETENTION_DAYS")?,
            notification_retention: retention(env, "NOTIFICATION_RESULT_RETENTION_DAYS")?,
            ..Self::default()
        };
        let app_env = env.get::<String>("APP_ENV");
        runtime.staging = app_env.as_deref() == Some("staging");
        let test_environment = matches!(
            app_env.as_deref(),
            Some("testing" | "staging" | "local" | "development")
        );
        let real = env.get::<String>(PROFILE_KEY);
        match env.get::<String>(FIXTURE_KEY).as_deref() {
            Some("true") => {
                ensure!(
                    app_env.as_deref() == Some("testing"),
                    "{FIXTURE_KEY} is testing-only"
                );
                ensure!(
                    real.is_none(),
                    "fixture profiles and real profiles cannot be mixed"
                );
                runtime.profiles = fixture_profiles();
                runtime.fixtures = Some(Mutex::new(FixtureState::default()));
                return Ok(runtime);
            }
            None | Some("false") => {}
            Some(_) => bail!("{FIXTURE_KEY} must be true or false"),
        }
        if test_environment {
            runtime.storage = Some(ObjectStorageClient::new()?);
        }
        let Some(raw) = real else {
            return Ok(runtime);
        };
        ensure!(raw.len() <= 65_536, "integration profile list is too large");
        let inputs: Vec<ProfileInput> = serde_json::from_str(&raw)
            .map_err(|_| anyhow::anyhow!("invalid integration profile list"))?;
        ensure!(inputs.len() <= 32, "too many integration profiles");
        ensure!(
            inputs.is_empty() || test_environment,
            "real integration profiles require a test environment"
        );
        for input in inputs {
            let profile = input.into_profile(env)?;
            ensure!(
                !runtime
                    .profiles
                    .iter()
                    .any(|existing| existing.provider == profile.provider
                        && existing.alias == profile.alias),
                "duplicate integration profile"
            );
            if let Some(queue) = profile.result_queue() {
                ensure!(
                    !runtime
                        .profiles
                        .iter()
                        .any(|existing| existing.result_queue() == Some(queue)),
                    "notification profiles must use separate result queues"
                );
            }
            runtime.profiles.push(profile);
        }
        if runtime
            .profiles
            .iter()
            .any(|profile| profile.provider == IntegrationProvider::AmazonSes)
        {
            runtime.sandbox = Some(SandboxClient::new()?);
        }
        if runtime
            .profiles
            .iter()
            .any(|profile| profile.provider.is_domestic_sms())
        {
            runtime.domestic_sms = Some(http_client::build_client()?);
        }
        Ok(runtime)
    }

    pub(crate) fn require_profile(
        &self,
        provider: IntegrationProvider,
        alias: &str,
    ) -> Result<&IntegrationProfile, ApiError> {
        self.find_profile(provider, alias)
            .ok_or_else(|| invalid("credentialRef", "unknown"))
    }

    fn find_profile(
        &self,
        provider: IntegrationProvider,
        alias: &str,
    ) -> Option<&IntegrationProfile> {
        self.profiles
            .iter()
            .find(|profile| profile.provider == provider && profile.alias == alias)
    }

    pub(crate) fn references(&self, provider: IntegrationProvider) -> Vec<String> {
        let mut names = self
            .profiles
            .iter()
            .filter(|profile| profile.provider == provider)
            .map(|profile| profile.alias.clone())
            .collect::<Vec<_>>();
        names.sort_unstable();
        names
    }

    pub(crate) fn cutoff(&self, family: IntegrationFamily, now: OffsetDateTime) -> i64 {
        let days = match family {
            IntegrationFamily::Storage => self.storage_retention,
            IntegrationFamily::Notification => self.notification_retention,
        };
        now.unix_timestamp().saturating_sub(days * 86_400)
    }

    pub(crate) async fn put(
        &self,
        profile: &IntegrationProfile,
        key: &str,
        body: &[u8],
        now: OffsetDateTime,
    ) -> Result<(), ObjectError> {
        let space = profile.object_space()?;
        let Some(fixtures) = &self.fixtures else {
            return self
                .storage
                .as_ref()
                .ok_or(ObjectError::Unavailable)?
                .put(&space, key, body, now)
                .await;
        };
        space.validate_key(key)?;
        if body.len() > MAX_OBJECT_BYTES {
            return Err(ObjectError::TooLarge);
        }
        let mut fixtures = fixtures.lock().map_err(|_| ObjectError::Unavailable)?;
        if key.starts_with("reject-") {
            return Err(ObjectError::Rejected);
        }
        if fixtures.objects.len() >= MAX_FIXTURE_OBJECTS {
            return Err(ObjectError::Unavailable);
        }
        match fixtures.objects.entry((profile.provider, key.to_owned())) {
            Entry::Vacant(entry) => {
                entry.insert(body.to_vec());
                Ok(())
            }
            Entry::Occupied(_) => Err(ObjectError::Rejected),
        }
    }

    pub(crate) async fn get(
        &self,
        profile: &IntegrationProfile,
        key: &str,
        now: OffsetDateTime,
    ) -> Result<Vec<u8>, ObjectError> {
        let space = profile.object_space()?;
        let Some(fixtures) = &self.fixtures else {
            return self
                .storage
                .as_ref()
                .ok_or(ObjectError::Unavailable)?
                .get(&space, key, now)
                .await;
        };
        space.validate_key(key)?;
        let fixtures = fixtures.lock().map_err(|_| ObjectError::Unavailable)?;
        fixtures
            .objects
            .get(&(profile.provider, key.to_owned()))
            .cloned()
            .ok_or(ObjectError::Rejected)
    }

    pub(crate) fn validate_target(
        &self,
        profile: &IntegrationProfile,
        target: &str,
    ) -> Result<(), SandboxError> {
        let connection = self
            .find_profile(profile.provider, &profile.alias)
            .ok_or(SandboxError::InvalidTarget)?
            .sandbox_connection()?;
        aws_sandbox::validate_target(&connection, target)
    }

    pub(crate) async fn preflight(
        &self,
        profile: &IntegrationProfile,
        target: &str,
        now: OffsetDateTime,
    ) -> Result<(), SandboxError> {
        let connection = profile.sandbox_connection()?;
        if self.fixtures.is_some() {
            return aws_sandbox::validate_target(&connection, target);
        }
        self.sandbox
            .as_ref()
            .ok_or(SandboxError::Unavailable)?
            .preflight(&connection, target, now)
            .await
    }

    pub(crate) async fn send(
        &self,
        profile: &IntegrationProfile,
        target: &str,
        record_id: &str,
        message: &Rendered<'_>,
        now: OffsetDateTime,
    ) -> Result<String, SandboxError> {
        let connection = profile.sandbox_connection()?;
        let Some(fixtures) = &self.fixtures else {
            return self
                .sandbox
                .as_ref()
                .ok_or(SandboxError::Unavailable)?
                .send(&connection, target, record_id, message, now)
                .await;
        };
        aws_sandbox::validate_target(&connection, target)?;
        if !aws_sandbox::valid_record_id(record_id) {
            return Err(SandboxError::InvalidTarget);
        }
        let mut fixtures = fixtures.lock().map_err(|_| SandboxError::Unavailable)?;
        if fixtures.events.len() >= MAX_FIXTURE_EVENTS {
            return Err(SandboxError::Unavailable);
        }
        let mut random = [0; 16];
        getrandom::getrandom(&mut random).map_err(|_| SandboxError::Unavailable)?;
        let message_id = format!("fixture-{}", HEXLOWER.encode(&random));
        let outcome = if matches!(target, "+14254147167" | "bounce@simulator.amazonses.com") {
            SandboxOutcome::Failed
        } else {
            SandboxOutcome::Succeeded
        };
        fixtures.events.push((
            profile.provider,
            SandboxEvent {
                record_id: Some(record_id.to_owned()),
                receipt_handle: message_id.clone(),
                message_id: Some(message_id.clone()),
                outcome: Some(outcome),
            },
        ));
        if target == "+14254147970" {
            // Simulate AWS accepting a request before the client loses its response.
            Err(SandboxError::Unavailable)
        } else {
            Ok(message_id)
        }
    }

    pub(crate) async fn receive(
        &self,
        profile: &IntegrationProfile,
        now: OffsetDateTime,
    ) -> Result<Vec<SandboxEvent>, SandboxError> {
        let Some(fixtures) = &self.fixtures else {
            return self
                .sandbox
                .as_ref()
                .ok_or(SandboxError::Unavailable)?
                .receive(&profile.sandbox_connection()?, now)
                .await;
        };
        let fixtures = fixtures.lock().map_err(|_| SandboxError::Unavailable)?;
        Ok(fixtures
            .events
            .iter()
            .filter(|(provider, _)| *provider == profile.provider)
            .take(3)
            .map(|(_, event)| SandboxEvent {
                record_id: event.record_id.clone(),
                message_id: event.message_id.clone(),
                outcome: event.outcome,
                receipt_handle: event.receipt_handle.clone(),
            })
            .collect())
    }

    pub(crate) async fn acknowledge(
        &self,
        profile: &IntegrationProfile,
        receipt_handle: &str,
        now: OffsetDateTime,
    ) -> Result<(), SandboxError> {
        let Some(fixtures) = &self.fixtures else {
            return self
                .sandbox
                .as_ref()
                .ok_or(SandboxError::Unavailable)?
                .acknowledge(&profile.sandbox_connection()?, receipt_handle, now)
                .await;
        };
        let mut fixtures = fixtures.lock().map_err(|_| SandboxError::Unavailable)?;
        fixtures.events.retain(|(provider, event)| {
            *provider != profile.provider || event.receipt_handle != receipt_handle
        });
        Ok(())
    }
}

#[derive(Default)]
struct FixtureState {
    objects: HashMap<(IntegrationProvider, String), Vec<u8>>,
    events: Vec<(IntegrationProvider, SandboxEvent)>,
    #[cfg(test)]
    sms_test_codes: HashMap<String, SecretString>,
}

impl std::fmt::Debug for FixtureState {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("FixtureState")
            .finish_non_exhaustive()
    }
}

fn fixture_profiles() -> Vec<IntegrationProfile> {
    let mut profiles = Vec::new();
    for (provider, region, bucket, vendor) in [
        (
            IntegrationProvider::Oss,
            "cn-hangzhou",
            "wearbase-fixture",
            ObjectVendor::Oss,
        ),
        (
            IntegrationProvider::Cos,
            "ap-beijing",
            "wearbase-fixture-1234567890",
            ObjectVendor::Cos,
        ),
    ] {
        profiles.push(IntegrationProfile {
            provider,
            alias: "fixture".to_owned(),
            region: region.to_owned(),
            credentials: fixture_credentials(),
            parameters: ProfileParameters::Storage {
                vendor,
                bucket: bucket.to_owned(),
                prefix: "wearbase-test/".to_owned(),
            },
        });
    }
    for (provider, kind, sender) in [
        (IntegrationProvider::AwsSms, SandboxKind::Sms, "simulator"),
        (
            IntegrationProvider::AmazonSes,
            SandboxKind::Email,
            "fixture@example.test",
        ),
    ] {
        profiles.push(IntegrationProfile {
            provider,
            alias: "fixture".to_owned(),
            region: "us-east-1".to_owned(),
            credentials: fixture_credentials(),
            parameters: ProfileParameters::Notification {
                kind,
                sender: sender.to_owned(),
                configuration_set: "fixture".to_owned(),
                queue_url: "https://sqs.us-east-1.amazonaws.com/123456789012/fixture".to_owned(),
            },
        });
    }
    for (provider, region) in [
        (IntegrationProvider::AliyunSms, "cn-hangzhou"),
        (IntegrationProvider::TencentSms, "ap-guangzhou"),
    ] {
        profiles.push(IntegrationProfile {
            provider,
            alias: "fixture".to_owned(),
            region: region.to_owned(),
            credentials: fixture_credentials(),
            parameters: ProfileParameters::DomesticSms(SmsProfile::fixture(provider)),
        });
    }
    profiles.push(smtp_profiles::fixture_profile());
    profiles
}

fn fixture_credentials() -> ProfileCredentials {
    ProfileCredentials {
        access_key_id: SecretString::from("fixture-id"),
        secret_access_key: SecretString::from("fixture-key"),
        session_token: None,
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used, reason = "test fixture assertions")]

    use laravel::config::Env;
    use time::OffsetDateTime;

    use super::{
        IntegrationFamily, IntegrationProvider, IntegrationRuntime, ObjectError,
        domestic_sms::{SmsError, SmsOutcome, SmsSubmission},
        fixture_profiles,
    };

    #[test]
    fn test_should_require_staging_and_a_nonempty_allowlist_for_domestic_sms() {
        let profiles = r#"[
          {"provider":"ALIYUN_SMS","credentialRef":"test_sms","region":"cn-hangzhou",
           "signName":"测试签名","allowedTestNumbers":["13800000000"]}
        ]"#;
        let empty_allowlist = profiles.replace("\"13800000000\"", "");
        for (environment, input, allowed) in [
            ("staging", profiles, true),
            ("staging", &empty_allowlist, false),
            ("development", profiles, false),
            ("testing", profiles, false),
            ("production", profiles, false),
        ] {
            let env = Env::from_iter([
                ("APP_ENV", environment),
                ("WEARBASE_INTEGRATION_PROFILES", input),
                ("WEARBASE_INTEGRATION_TEST_SMS_ACCESS_KEY_ID", "fixture-id"),
                (
                    "WEARBASE_INTEGRATION_TEST_SMS_SECRET_ACCESS_KEY",
                    "fixture-key",
                ),
            ]);
            assert_eq!(
                IntegrationRuntime::from_env(&env).is_ok(),
                allowed,
                "{environment}"
            );
        }
    }

    #[test]
    fn test_should_reject_real_aws_sms_profiles() {
        let env = Env::from_iter([
            ("APP_ENV", "staging"),
            (
                "WEARBASE_INTEGRATION_PROFILES",
                r#"[
              {"provider":"AWS_SMS","credentialRef":"test_sms","region":"us-east-1",
               "sender":"phone-simulator1","configurationSet":"sms-test",
               "queueUrl":"https://sqs.us-east-1.amazonaws.com/123456789012/sms"}
            ]"#,
            ),
            ("WEARBASE_INTEGRATION_TEST_SMS_ACCESS_KEY_ID", "fixture-id"),
            (
                "WEARBASE_INTEGRATION_TEST_SMS_SECRET_ACCESS_KEY",
                "fixture-key",
            ),
        ]);
        assert!(IntegrationRuntime::from_env(&env).is_err());
    }

    #[tokio::test]
    async fn test_should_normalize_exact_allowlisted_domestic_sms_targets() {
        let env = Env::from_iter([
            ("APP_ENV", "testing"),
            ("WEARBASE_INTEGRATION_FIXTURES", "true"),
        ]);
        let runtime = IntegrationRuntime::from_env(&env).unwrap();
        let now = OffsetDateTime::UNIX_EPOCH;
        for provider in [
            IntegrationProvider::AliyunSms,
            IntegrationProvider::TencentSms,
        ] {
            let profile = runtime.require_profile(provider, "fixture").unwrap();
            let target = runtime.domestic_sms_target(profile, "13800000000").unwrap();
            assert_eq!(target, "+8613800000000");
            assert_eq!(
                runtime.domestic_sms_target(profile, &target).unwrap(),
                target
            );
            for input in ["+8613700000000", "+16505550101", "138 0000 0000"] {
                assert!(runtime.domestic_sms_target(profile, input).is_err());
            }
            let mut request = SmsSubmission {
                target: &target,
                template_id: "fixture-template",
                variables: &[],
                record_id: "record-1",
            };
            let first = runtime
                .send_domestic_sms(profile, &request, now)
                .await
                .unwrap();
            request.record_id = "record-2";
            let second = runtime
                .send_domestic_sms(profile, &request, now)
                .await
                .unwrap();
            assert_ne!(first, second);
            assert!(matches!(
                runtime
                    .domestic_sms_receipt(profile, &target, &first, now, now)
                    .await,
                Ok(Some(SmsOutcome::Succeeded))
            ));
            request.target = "+8613900000000";
            request.record_id = "record-3";
            let failed = runtime
                .send_domestic_sms(profile, &request, now)
                .await
                .unwrap();
            assert!(matches!(
                runtime
                    .domestic_sms_receipt(profile, request.target, &failed, now, now)
                    .await,
                Ok(Some(SmsOutcome::Failed))
            ));
            request.target = "+8613700000000";
            assert!(matches!(
                runtime.send_domestic_sms(profile, &request, now).await,
                Err(SmsError::Rejected)
            ));
        }
    }

    #[test]
    fn test_should_limit_provider_fixtures_to_testing() {
        let production = Env::from_iter([
            ("APP_ENV", "staging"),
            ("WEARBASE_INTEGRATION_FIXTURES", "true"),
        ]);
        assert!(IntegrationRuntime::from_env(&production).is_err());

        let mixed = Env::from_iter([
            ("APP_ENV", "testing"),
            ("WEARBASE_INTEGRATION_FIXTURES", "true"),
            ("WEARBASE_INTEGRATION_PROFILES", "[]"),
        ]);
        assert!(IntegrationRuntime::from_env(&mixed).is_err());
    }

    #[test]
    fn test_should_build_storage_client_for_allowed_environments_without_profiles() {
        for environment in ["staging", "testing", "local", "development"] {
            let env = Env::from_iter([("APP_ENV", environment)]);
            let runtime = IntegrationRuntime::from_env(&env).unwrap();
            assert!(runtime.storage.is_some(), "{environment}");
        }

        for environment in ["production", "preview"] {
            let env = Env::from_iter([("APP_ENV", environment)]);
            let runtime = IntegrationRuntime::from_env(&env).unwrap();
            assert!(runtime.storage.is_none(), "{environment}");
        }
    }

    #[test]
    fn test_should_validate_keys_against_supplied_managed_profile() {
        let mut profile = fixture_profiles().into_iter().next().unwrap();
        profile.alias = "console-managed".to_owned();
        assert_eq!(profile.validate_key("probe.dat"), Ok(()));
        assert_eq!(
            profile.validate_key("../outside.dat"),
            Err(ObjectError::InvalidTarget)
        );
    }

    #[test]
    fn test_should_parse_independent_retention_cutoffs() {
        let env = Env::from_iter([("STORAGE_RESULT_RETENTION_DAYS", "31")]);
        let runtime = IntegrationRuntime::from_env(&env).unwrap();
        assert_eq!(
            runtime.cutoff(IntegrationFamily::Storage, OffsetDateTime::UNIX_EPOCH),
            -2_678_400
        );
        assert_eq!(
            runtime.cutoff(IntegrationFamily::Notification, OffsetDateTime::UNIX_EPOCH),
            -7_776_000
        );
    }

    #[test]
    fn test_should_reject_retired_ses_profiles() {
        let profiles = r#"[
          {"provider":"AMAZON_SES","credentialRef":"test_sms","region":"us-east-1",
           "sender":"other@example.test","configurationSet":"other-test",
           "queueUrl":"https://sqs.us-east-1.amazonaws.com/123456789012/shared"},
          {"provider":"AMAZON_SES","credentialRef":"test_mail","region":"us-east-1",
           "sender":"test@example.test","configurationSet":"mail-test",
           "queueUrl":"https://sqs.us-east-1.amazonaws.com/123456789012/shared"}
        ]"#;
        let env = Env::from_iter([
            ("APP_ENV", "staging"),
            ("WEARBASE_INTEGRATION_PROFILES", profiles),
            ("WEARBASE_INTEGRATION_TEST_SMS_ACCESS_KEY_ID", "fixture-id"),
            (
                "WEARBASE_INTEGRATION_TEST_SMS_SECRET_ACCESS_KEY",
                "fixture-key",
            ),
            ("WEARBASE_INTEGRATION_TEST_MAIL_ACCESS_KEY_ID", "fixture-id"),
            (
                "WEARBASE_INTEGRATION_TEST_MAIL_SECRET_ACCESS_KEY",
                "fixture-key",
            ),
        ]);
        let error = IntegrationRuntime::from_env(&env).unwrap_err();
        assert_eq!(
            error.to_string(),
            "AWS SMS and SES profiles have been retired"
        );
    }
}

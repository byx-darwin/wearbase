//! Deployment-owned test profiles and the external integration boundary.

pub(crate) mod aws_sandbox;
mod http_client;
pub(crate) mod object_storage;

use std::{
    collections::{HashMap, hash_map::Entry},
    fmt,
    sync::Mutex,
};

use anyhow::{Result, bail, ensure};
use data_encoding::HEXLOWER;
use laravel::config::Env;
use secrecy::{ExposeSecret, SecretString};
use serde::Deserialize;
use time::OffsetDateTime;

use self::{
    aws_sandbox::{
        Rendered, SandboxClient, SandboxConnection, SandboxError, SandboxEvent, SandboxKind,
        SandboxOutcome,
    },
    object_storage::{
        MAX_OBJECT_BYTES, ObjectError, ObjectSpace, ObjectStorageClient, ObjectVendor,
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
    fixtures: Option<Mutex<FixtureState>>,
    storage_retention: i64,
    notification_retention: i64,
}

impl Default for IntegrationRuntime {
    fn default() -> Self {
        Self {
            profiles: Vec::new(),
            storage: None,
            sandbox: None,
            fixtures: None,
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
}

impl IntegrationProfile {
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
            ProfileParameters::Storage { .. } => None,
            ProfileParameters::Notification { queue_url, .. } => Some(queue_url),
        }
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct ProfileInput {
    provider: String,
    credential_ref: String,
    region: String,
    bucket: Option<String>,
    object_prefix: Option<String>,
    sender: Option<String>,
    configuration_set: Option<String>,
    queue_url: Option<String>,
}

impl ProfileInput {
    fn into_profile(self, env: &Env) -> Result<IntegrationProfile> {
        let provider = IntegrationProvider::from_str_name(&self.provider)
            .filter(|provider| *provider != IntegrationProvider::Unspecified)
            .ok_or_else(|| anyhow::anyhow!("unknown integration provider"))?;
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
                    prefix: required(self.object_prefix, "objectPrefix", 512)?,
                }
            }
            IntegrationProvider::AwsSms | IntegrationProvider::AmazonSes => {
                ensure!(
                    self.bucket.is_none() && self.object_prefix.is_none(),
                    "storage fields cannot configure a notification provider"
                );
                ProfileParameters::Notification {
                    kind: if provider == IntegrationProvider::AwsSms {
                        SandboxKind::Sms
                    } else {
                        SandboxKind::Email
                    },
                    sender: required(self.sender, "sender", 256)?,
                    configuration_set: required(self.configuration_set, "configurationSet", 64)?,
                    queue_url: required(self.queue_url, "queueUrl", 256)?,
                }
            }
            IntegrationProvider::Unspecified => bail!("unknown integration provider"),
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
        } else {
            profile
                .sandbox_connection()
                .and_then(|connection| connection.validate())
                .map_err(|_| anyhow::anyhow!("invalid notification integration profile"))?;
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
    pub(crate) fn from_env(env: &Env) -> Result<Self> {
        let mut runtime = Self {
            storage_retention: retention(env, "STORAGE_RESULT_RETENTION_DAYS")?,
            notification_retention: retention(env, "NOTIFICATION_RESULT_RETENTION_DAYS")?,
            ..Self::default()
        };
        let app_env = env.get::<String>("APP_ENV");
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
        let Some(raw) = real else {
            return Ok(runtime);
        };
        ensure!(raw.len() <= 65_536, "integration profile list is too large");
        let inputs: Vec<ProfileInput> = serde_json::from_str(&raw)
            .map_err(|_| anyhow::anyhow!("invalid integration profile list"))?;
        ensure!(inputs.len() <= 32, "too many integration profiles");
        ensure!(
            inputs.is_empty()
                || matches!(
                    app_env.as_deref(),
                    Some("testing" | "staging" | "local" | "development")
                ),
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
            .any(|profile| profile.provider.family() == Some(IntegrationFamily::Storage))
        {
            runtime.storage = Some(ObjectStorageClient::new()?);
        }
        if runtime
            .profiles
            .iter()
            .any(|profile| profile.provider.family() == Some(IntegrationFamily::Notification))
        {
            runtime.sandbox = Some(SandboxClient::new()?);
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

    pub(crate) fn validate_key(
        &self,
        profile: &IntegrationProfile,
        key: &str,
    ) -> Result<(), ObjectError> {
        self.find_profile(profile.provider, &profile.alias)
            .ok_or(ObjectError::InvalidTarget)?
            .object_space()?
            .validate_key(key)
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

    use super::{IntegrationFamily, IntegrationRuntime};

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
    fn test_should_reject_shared_notification_result_queue() {
        let profiles = r#"[
          {"provider":"AWS_SMS","credentialRef":"test_sms","region":"us-east-1",
           "sender":"phone-simulator1","configurationSet":"sms-test",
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
            "notification profiles must use separate result queues"
        );
    }
}

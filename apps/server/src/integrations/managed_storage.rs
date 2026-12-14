//! Encryption and validation for console-managed test storage connections.

use laravel::crypt;
use secrecy::{ExposeSecret, SecretString};
use serde::{Deserialize, Serialize};

use super::{
    IntegrationProfile, IntegrationRuntime, MANAGED_CONNECTION_REF, ProfileCredentials,
    ProfileParameters,
    object_storage::{ObjectField, ObjectVendor},
};
use crate::{
    domain::{ApiError, BusinessCode, integration::invalid},
    proto::admin::v1::{self, IntegrationProvider},
};

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct StoredConnection<S> {
    provider: S,
    region: S,
    bucket: S,
    object_prefix: S,
    access_key_id: S,
    secret_access_key: S,
    session_token: Option<S>,
}

impl IntegrationRuntime {
    /// Whether this test environment permits console-managed connections.
    pub(crate) fn managed_storage_allowed(&self) -> bool {
        self.storage.is_some() || self.fixtures.is_some()
    }

    /// Validates and encrypts a replacement connection before persistence.
    pub(crate) fn prepare_managed_storage(
        &self,
        provider: IntegrationProvider,
        input: &v1::StorageConnectionInput,
        previous: Option<&str>,
    ) -> Result<String, ApiError> {
        if !self.managed_storage_allowed() {
            return Err(ApiError::new(BusinessCode::PermissionDenied));
        }
        let vendor =
            vendor(provider).ok_or_else(|| invalid("storageConnection", "wrong_provider"))?;
        let credentials = if let Some(credentials) = &input.credentials {
            ProfileCredentials {
                access_key_id: SecretString::from(credentials.access_key_id.as_str()),
                secret_access_key: SecretString::from(credentials.secret_access_key.as_str()),
                session_token: credentials.session_token.as_deref().map(SecretString::from),
            }
        } else {
            let previous =
                previous.ok_or_else(|| invalid("storageConnection.credentials", "required"))?;
            self.decode_managed_storage(provider, previous)?.credentials
        };
        let profile = IntegrationProfile {
            provider,
            alias: MANAGED_CONNECTION_REF.to_owned(),
            region: input.region.clone(),
            credentials,
            parameters: ProfileParameters::Storage {
                vendor,
                bucket: input.bucket.clone(),
                prefix: input.object_prefix.clone(),
            },
        };
        let space = profile.object_space().map_err(|_| ApiError::internal())?;
        if let Some(field) = space.invalid_field() {
            return Err(invalid(input_field(field), "invalid"));
        }
        let payload = StoredConnection {
            provider: provider.as_str_name(),
            region: space.region,
            bucket: space.bucket,
            object_prefix: space.prefix,
            access_key_id: space.access_key_id,
            secret_access_key: space.secret_access_key,
            session_token: space.session_token,
        };
        let plaintext =
            SecretString::from(serde_json::to_string(&payload).map_err(|_| ApiError::internal())?);
        crypt::encrypt_string(plaintext.expose_secret()).map_err(|_| unavailable())
    }

    /// Returns only the public destination metadata of the active connection.
    pub(crate) fn managed_storage_view(
        &self,
        provider: IntegrationProvider,
        encrypted: &str,
    ) -> Result<v1::ManagedStorageConfig, ApiError> {
        let profile = self.decode_managed_storage(provider, encrypted)?;
        let ProfileParameters::Storage { bucket, prefix, .. } = profile.parameters else {
            return Err(unavailable());
        };
        Ok(v1::ManagedStorageConfig {
            region: profile.region,
            bucket,
            object_prefix: prefix,
        })
    }

    /// Decrypts a connection for use by the signed object storage client.
    pub(crate) fn decode_managed_storage(
        &self,
        provider: IntegrationProvider,
        encrypted: &str,
    ) -> Result<IntegrationProfile, ApiError> {
        if !self.managed_storage_allowed() {
            return Err(unavailable());
        }
        let vendor = vendor(provider).ok_or_else(unavailable)?;
        let plaintext =
            SecretString::from(crypt::decrypt_string(encrypted).map_err(|_| unavailable())?);
        let payload: StoredConnection<String> =
            serde_json::from_str(plaintext.expose_secret()).map_err(|_| unavailable())?;
        let credentials = ProfileCredentials {
            access_key_id: SecretString::from(payload.access_key_id),
            secret_access_key: SecretString::from(payload.secret_access_key),
            session_token: payload.session_token.map(SecretString::from),
        };
        if payload.provider != provider.as_str_name() {
            return Err(unavailable());
        }
        let profile = IntegrationProfile {
            provider,
            alias: MANAGED_CONNECTION_REF.to_owned(),
            region: payload.region,
            credentials,
            parameters: ProfileParameters::Storage {
                vendor,
                bucket: payload.bucket,
                prefix: payload.object_prefix,
            },
        };
        profile
            .object_space()
            .and_then(|space| space.validate())
            .map_err(|_| unavailable())?;
        Ok(profile)
    }
}

fn vendor(provider: IntegrationProvider) -> Option<ObjectVendor> {
    match provider {
        IntegrationProvider::Oss => Some(ObjectVendor::Oss),
        IntegrationProvider::Cos => Some(ObjectVendor::Cos),
        _ => None,
    }
}

fn input_field(field: ObjectField) -> &'static str {
    match field {
        ObjectField::Region => "storageConnection.region",
        ObjectField::Bucket => "storageConnection.bucket",
        ObjectField::Prefix => "storageConnection.objectPrefix",
        ObjectField::AccessKeyId => "storageConnection.credentials.accessKeyId",
        ObjectField::SecretAccessKey => "storageConnection.credentials.secretAccessKey",
        ObjectField::SessionToken => "storageConnection.credentials.sessionToken",
    }
}

fn unavailable() -> ApiError {
    ApiError::new(BusinessCode::ServiceUnavailable)
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used, reason = "test fixture assertions")]

    use laravel::{
        Application,
        config::Env,
        crypt::{Cipher, Encrypter},
    };

    use super::{BusinessCode, IntegrationProvider, IntegrationRuntime, v1};

    fn connection() -> v1::StorageConnectionInput {
        v1::StorageConnectionInput {
            region: "ap-beijing".to_owned(),
            bucket: "test-bucket-1234567890".to_owned(),
            object_prefix: "probes/write/".to_owned(),
            credentials: Some(v1::StorageCredentials {
                access_key_id: "fixture-key-id".to_owned(),
                secret_access_key: "fixture-secret-value".to_owned(),
                session_token: Some("fixture-token+/=".to_owned()),
            }),
        }
    }

    #[tokio::test]
    async fn test_should_retain_credentials_only_when_the_pair_is_omitted() {
        let directory = tempfile::tempdir().unwrap();
        let base_path = directory.path().to_string_lossy();
        let key = Encrypter::generate_key(Cipher::Aes256Cbc);
        let env = Env::from_iter([
            ("APP_BASE_PATH", base_path.as_ref()),
            ("APP_ENV", "testing"),
            ("APP_KEY", &key),
            ("WEARBASE_INTEGRATION_FIXTURES", "true"),
        ]);
        let runtime = IntegrationRuntime::from_env(&env).unwrap();
        let app = Application::configure()
            .replace_env(env)
            .try_create()
            .unwrap();
        app.scope(async || {
            let provider = IntegrationProvider::Cos;
            let mut connection = connection();
            let initial = runtime
                .prepare_managed_storage(provider, &connection, None)
                .unwrap();
            assert!(!initial.contains("fixture-secret-value"));
            assert_eq!(
                runtime.managed_storage_view(provider, &initial).unwrap(),
                v1::ManagedStorageConfig {
                    region: "ap-beijing".to_owned(),
                    bucket: "test-bucket-1234567890".to_owned(),
                    object_prefix: "probes/write/".to_owned(),
                }
            );
            // This valid COS bucket is also valid for OSS. The sealed provider still binds it to
            // COS.
            assert!(matches!(
                runtime.decode_managed_storage(IntegrationProvider::Oss, &initial),
                Err(error) if error.code() == BusinessCode::ServiceUnavailable
            ));

            connection.credentials = None;
            assert!(
                runtime
                    .prepare_managed_storage(provider, &connection, None)
                    .is_err()
            );
            connection.object_prefix = "other-probes/".to_owned();
            let edited = runtime
                .prepare_managed_storage(provider, &connection, Some(&initial))
                .unwrap();
            let profile = runtime.decode_managed_storage(provider, &edited).unwrap();
            let space = profile.object_space().unwrap();
            assert!(matches!(space.access_key_id, "fixture-key-id"));
            assert!(matches!(space.secret_access_key, "fixture-secret-value"));
            assert!(matches!(space.session_token, Some("fixture-token+/=")));
            assert_eq!(space.prefix, "other-probes/");

            connection.credentials = Some(v1::StorageCredentials {
                access_key_id: "rotated-key-id".to_owned(),
                secret_access_key: "rotated-secret-value".to_owned(),
                session_token: None,
            });
            let rotated = runtime
                .prepare_managed_storage(provider, &connection, Some("corrupt"))
                .unwrap();
            let profile = runtime.decode_managed_storage(provider, &rotated).unwrap();
            let space = profile.object_space().unwrap();
            assert!(matches!(space.access_key_id, "rotated-key-id"));
            assert!(matches!(space.secret_access_key, "rotated-secret-value"));
            assert!(space.session_token.is_none());
        })
        .await;
    }

    #[test]
    fn test_should_reject_invalid_connection_fields_before_encrypting() {
        let env = Env::from_iter([("APP_ENV", "testing")]);
        let runtime = IntegrationRuntime::from_env(&env).unwrap();
        let provider = IntegrationProvider::Cos;
        let check_field = |malformed: &v1::StorageConnectionInput, field: &str| {
            let error = runtime
                .prepare_managed_storage(provider, malformed, None)
                .unwrap_err();
            assert_eq!(error.code(), BusinessCode::InvalidField);
            assert_eq!(
                error.data(),
                Some(&serde_json::json!({"fields": [{"field": field, "reason": "invalid"}]}))
            );
        };

        let mut malformed = connection();
        malformed.region = "ap-beijing ".to_owned();
        check_field(&malformed, "storageConnection.region");

        malformed = connection();
        malformed.bucket = "missing-cos-account".to_owned();
        check_field(&malformed, "storageConnection.bucket");

        malformed = connection();
        malformed.object_prefix = "probes/../escape".to_owned();
        check_field(&malformed, "storageConnection.objectPrefix");

        malformed = connection();
        malformed
            .credentials
            .as_mut()
            .unwrap()
            .access_key_id
            .push(' ');
        check_field(&malformed, "storageConnection.credentials.accessKeyId");

        malformed = connection();
        malformed
            .credentials
            .as_mut()
            .unwrap()
            .secret_access_key
            .clear();
        check_field(&malformed, "storageConnection.credentials.secretAccessKey");

        malformed = connection();
        malformed.credentials.as_mut().unwrap().session_token = Some("invalid token".to_owned());
        check_field(&malformed, "storageConnection.credentials.sessionToken");
    }

    #[test]
    fn test_should_reject_configuring_and_using_managed_storage_in_production() {
        let env = Env::from_iter([("APP_ENV", "production")]);
        let runtime = IntegrationRuntime::from_env(&env).unwrap();
        assert!(matches!(
            runtime.prepare_managed_storage(IntegrationProvider::Cos, &connection(), None),
            Err(error) if error.code() == BusinessCode::PermissionDenied
        ));
        assert!(matches!(
            runtime.decode_managed_storage(IntegrationProvider::Cos, "opaque"),
            Err(error) if error.code() == BusinessCode::ServiceUnavailable
        ));
    }
}

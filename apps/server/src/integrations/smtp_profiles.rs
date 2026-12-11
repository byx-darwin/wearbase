//! SMTP test profiles, approved mailboxes and sealed console credentials.

use std::collections::BTreeSet;

use anyhow::{Result, ensure};
use laravel::{config::Env, crypt};
use secrecy::{ExposeSecret, SecretString};

use super::{
    IntegrationProfile, IntegrationRuntime, MANAGED_CONNECTION_REF, ProfileCredentials,
    ProfileInput, ProfileParameters,
    aws_sandbox::Rendered,
    smtp::{self, SmtpConnection, SmtpError},
    valid_alias,
};
use crate::{
    domain::{ApiError, BusinessCode, integration::invalid},
    proto::admin::v1::{self, IntegrationProvider},
};

pub(super) struct SmtpProfile {
    host: String,
    port: u16,
    sender: String,
    sender_name: Option<String>,
    allowed: BTreeSet<String>,
}

impl SmtpProfile {
    fn validate(settings: &v1::ManagedSmtpConfig) -> Result<Self, ApiError> {
        if !smtp::valid_host(&settings.host) {
            return Err(invalid("smtpConnection.settings.host", "invalid"));
        }
        let port = u16::try_from(settings.port)
            .ok()
            .filter(|port| *port != 0)
            .ok_or_else(|| invalid("smtpConnection.settings.port", "invalid"))?;
        let sender = canonical_address(&settings.sender)
            .ok_or_else(|| invalid("smtpConnection.settings.sender", "invalid"))?;
        if settings
            .sender_name
            .as_ref()
            .is_some_and(|name| !smtp::valid_credential(name, 256))
        {
            return Err(invalid("smtpConnection.settings.senderName", "invalid"));
        }
        let field = "smtpConnection.settings.allowedTestEmails";
        if !(1..=64).contains(&settings.allowed_test_emails.len()) {
            return Err(invalid(field, "invalid"));
        }
        let mut allowed = BTreeSet::new();
        for address in &settings.allowed_test_emails {
            let address = canonical_address(address).ok_or_else(|| invalid(field, "invalid"))?;
            if !allowed.insert(address) {
                return Err(invalid(field, "duplicate"));
            }
        }
        Ok(Self {
            host: settings.host.to_ascii_lowercase(),
            port,
            sender,
            sender_name: settings.sender_name.clone(),
            allowed,
        })
    }

    fn into_settings(self) -> v1::ManagedSmtpConfig {
        v1::ManagedSmtpConfig {
            host: self.host,
            port: u32::from(self.port),
            sender: self.sender,
            sender_name: self.sender_name,
            allowed_test_emails: self.allowed.into_iter().collect(),
        }
    }

    fn into_profile(self, alias: String, credentials: v1::SmtpCredentials) -> IntegrationProfile {
        IntegrationProfile {
            provider: IntegrationProvider::Smtp,
            alias,
            region: String::new(),
            credentials: ProfileCredentials {
                access_key_id: SecretString::from(credentials.username),
                secret_access_key: SecretString::from(credentials.password),
                session_token: None,
            },
            parameters: ProfileParameters::Smtp(self),
        }
    }
}

fn validate_credentials(credentials: &v1::SmtpCredentials) -> Result<(), ApiError> {
    if !smtp::valid_credential(&credentials.username, 256) {
        return Err(invalid("smtpConnection.credentials.username", "invalid"));
    }
    if !smtp::valid_credential(&credentials.password, 512) {
        return Err(invalid("smtpConnection.credentials.password", "invalid"));
    }
    Ok(())
}

pub(crate) fn canonical_address(value: &str) -> Option<String> {
    if value.len() > 254 {
        return None;
    }
    let (local, domain) = value.rsplit_once('@')?;
    let normalized = format!("{local}@{}", domain.to_ascii_lowercase());
    smtp::valid_address(&normalized).then_some(normalized)
}

impl ProfileInput {
    pub(super) fn into_smtp_profile(self, env: &Env) -> Result<IntegrationProfile> {
        ensure!(
            env.get::<String>("APP_ENV").as_deref() == Some("staging"),
            "real SMTP profiles require APP_ENV=staging",
        );
        ensure!(
            self.region.is_empty()
                && self.bucket.is_none()
                && self.object_prefix.is_none()
                && self.configuration_set.is_none()
                && self.queue_url.is_none()
                && self.sign_name.is_none()
                && self.sdk_app_id.is_none()
                && self.allowed_test_numbers.is_none(),
            "SMTP profiles cannot use storage, region, SMS or queue fields",
        );
        let alias = self.credential_ref;
        ensure!(valid_alias(&alias), "invalid integration credentialRef");
        let prefix = format!("WEARBASE_INTEGRATION_{}", alias.to_ascii_uppercase());
        let credentials = v1::SmtpCredentials {
            username: env
                .get::<String>(&format!("{prefix}_SMTP_USERNAME"))
                .unwrap_or_default(),
            password: env
                .get::<String>(&format!("{prefix}_SMTP_PASSWORD"))
                .unwrap_or_default(),
        };
        validate_credentials(&credentials)
            .map_err(|_| anyhow::anyhow!("invalid SMTP credentials"))?;
        let settings = SmtpProfile::validate(&v1::ManagedSmtpConfig {
            host: self.smtp_host.unwrap_or_default(),
            port: u32::from(self.smtp_port.unwrap_or_default()),
            sender: self.sender.unwrap_or_default(),
            sender_name: self.sender_name,
            allowed_test_emails: self.allowed_test_emails.unwrap_or_default(),
        })
        .map_err(|_| anyhow::anyhow!("invalid SMTP profile settings"))?;
        Ok(settings.into_profile(alias, credentials))
    }
}

impl IntegrationProfile {
    pub(crate) fn smtp_target(&self, target: &str) -> Result<String, ApiError> {
        let ProfileParameters::Smtp(settings) = &self.parameters else {
            return Err(ApiError::internal());
        };
        let address = canonical_address(target).ok_or_else(|| invalid("target", "invalid"))?;
        if !settings.allowed.contains(&address) {
            return Err(invalid("target", "not_in_smtp_test_allowlist"));
        }
        Ok(address)
    }
}

impl IntegrationRuntime {
    pub(crate) fn managed_smtp_allowed(&self) -> bool {
        self.staging || self.fixtures.is_some()
    }

    pub(crate) fn prepare_managed_smtp(
        &self,
        input: &v1::SmtpConnectionInput,
        previous: Option<&str>,
    ) -> Result<String, ApiError> {
        if !self.managed_smtp_allowed() {
            return Err(ApiError::new(BusinessCode::PermissionDenied));
        }
        let settings = SmtpProfile::validate(
            input
                .settings
                .as_ref()
                .ok_or_else(|| invalid("smtpConnection.settings", "required"))?,
        )?;
        let credentials = if let Some(credentials) = &input.credentials {
            validate_credentials(credentials)?;
            credentials.clone()
        } else {
            let previous =
                previous.ok_or_else(|| invalid("smtpConnection.credentials", "required"))?;
            let (old, credentials) = self.load_managed_smtp(previous)?;
            if old.host != settings.host || old.port != settings.port {
                return Err(invalid(
                    "smtpConnection.credentials",
                    "required_for_server_change",
                ));
            }
            credentials
        };
        let payload = v1::SmtpConnectionInput {
            settings: Some(settings.into_settings()),
            credentials: Some(credentials),
        };
        let plaintext =
            SecretString::from(serde_json::to_string(&payload).map_err(|_| ApiError::internal())?);
        crypt::encrypt_string(plaintext.expose_secret()).map_err(|_| unavailable())
    }

    pub(crate) fn managed_smtp_view(
        &self,
        encrypted: &str,
    ) -> Result<v1::ManagedSmtpConfig, ApiError> {
        let (settings, _) = self.load_managed_smtp(encrypted)?;
        Ok(settings.into_settings())
    }

    pub(crate) fn decode_managed_smtp(
        &self,
        encrypted: &str,
    ) -> Result<IntegrationProfile, ApiError> {
        let (settings, credentials) = self.load_managed_smtp(encrypted)?;
        Ok(settings.into_profile(MANAGED_CONNECTION_REF.to_owned(), credentials))
    }

    fn load_managed_smtp(
        &self,
        encrypted: &str,
    ) -> Result<(SmtpProfile, v1::SmtpCredentials), ApiError> {
        if !self.managed_smtp_allowed() {
            return Err(unavailable());
        }
        let plaintext =
            SecretString::from(crypt::decrypt_string(encrypted).map_err(|_| unavailable())?);
        let payload: v1::SmtpConnectionInput =
            serde_json::from_str(plaintext.expose_secret()).map_err(|_| unavailable())?;
        let credentials = payload.credentials.ok_or_else(unavailable)?;
        validate_credentials(&credentials).map_err(|_| unavailable())?;
        let settings = SmtpProfile::validate(payload.settings.as_ref().ok_or_else(unavailable)?)
            .map_err(|_| unavailable())?;
        Ok((settings, credentials))
    }

    pub(crate) async fn send_smtp(
        &self,
        profile: &IntegrationProfile,
        target: &str,
        message: &Rendered<'_>,
        record_id: &str,
    ) -> Result<(), SmtpError> {
        let ProfileParameters::Smtp(settings) = &profile.parameters else {
            return Err(SmtpError::InvalidMessage);
        };
        let target = profile
            .smtp_target(target)
            .map_err(|_| SmtpError::InvalidMessage)?;
        if self.fixtures.is_some() {
            return match target.as_str() {
                "success@smtp.example.test" => Ok(()),
                "reject@smtp.example.test" => Err(SmtpError::Rejected),
                _ => Err(SmtpError::Unavailable),
            };
        }
        let connection = SmtpConnection {
            host: &settings.host,
            port: settings.port,
            username: profile.credentials.access_key_id.expose_secret(),
            password: profile.credentials.secret_access_key.expose_secret(),
            sender: &settings.sender,
            sender_name: settings.sender_name.as_deref(),
        };
        smtp::send(&connection, &target, message, record_id).await
    }
}

fn unavailable() -> ApiError {
    ApiError::new(BusinessCode::ServiceUnavailable)
}

pub(super) fn fixture_profile() -> IntegrationProfile {
    IntegrationProfile {
        provider: IntegrationProvider::Smtp,
        alias: "fixture".to_owned(),
        region: String::new(),
        credentials: super::fixture_credentials(),
        parameters: ProfileParameters::Smtp(SmtpProfile {
            host: "smtp.example.test".to_owned(),
            port: 465,
            sender: "fixture@smtp.example.test".to_owned(),
            sender_name: None,
            allowed: ["success", "reject", "ambiguous"]
                .into_iter()
                .map(|scenario| format!("{scenario}@smtp.example.test"))
                .collect(),
        }),
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::expect_used, reason = "test fixture assertions")]

    use super::{Env, IntegrationProvider, IntegrationRuntime, canonical_address};

    #[test]
    fn test_should_require_staging_smtp_tls_profile_and_an_explicit_allowlist() {
        const PROFILE: &str = r#"[{
            "provider":"SMTP", "credentialRef":"test_mail",
            "smtpHost":"smtp.example.com", "smtpPort":465, "sender":"mailer@example.com",
            "allowedTestEmails":["recipient@example.com"]
        }]"#;
        let make_env = |environment: &str, profile: &str| {
            Env::from_iter([
                ("APP_ENV", environment.to_owned()),
                ("WEARBASE_INTEGRATION_PROFILES", profile.to_owned()),
                (
                    "WEARBASE_INTEGRATION_TEST_MAIL_SMTP_USERNAME",
                    "fixture-user".to_owned(),
                ),
                (
                    "WEARBASE_INTEGRATION_TEST_MAIL_SMTP_PASSWORD",
                    "fixture-password".to_owned(),
                ),
            ])
        };
        for environment in ["production", "local", "development", "testing"] {
            assert!(IntegrationRuntime::from_env(&make_env(environment, PROFILE)).is_err());
        }
        for invalid_profile in [
            PROFILE.replace("\"recipient@example.com\"", ""),
            PROFILE.replace("smtp.example.com", "127.0.0.1"),
            PROFILE.replace("465", "0"),
        ] {
            assert!(
                IntegrationRuntime::from_env(&make_env("staging", invalid_profile.as_str()))
                    .is_err()
            );
        }
        let runtime =
            IntegrationRuntime::from_env(&make_env("staging", PROFILE)).expect("staging profile");
        let profile = runtime
            .require_profile(IntegrationProvider::Smtp, "test_mail")
            .expect("configured alias");
        assert_eq!(
            profile
                .smtp_target("recipient@EXAMPLE.com")
                .expect("allowlisted"),
            "recipient@example.com",
        );
        assert!(profile.smtp_target("another@example.com").is_err());
        assert!(
            profile
                .smtp_target("recipient@example.com,another@example.com")
                .is_err()
        );
    }

    #[test]
    fn test_should_normalize_only_the_email_domain() {
        assert_eq!(
            canonical_address("Test+tag@Example.COM").as_deref(),
            Some("Test+tag@example.com")
        );
        assert!(canonical_address(" Test+tag@Example.COM").is_none());
    }
}

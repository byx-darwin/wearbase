//! Staging-only domestic SMS dispatch through Alibaba Cloud and Tencent Cloud.

mod aliyun;
mod tencent;

use std::{collections::HashSet, fmt};

use anyhow::{Result, anyhow, ensure};
use secrecy::ExposeSecret;
#[cfg(test)]
use secrecy::SecretString;
use time::OffsetDateTime;

use super::{
    IntegrationProfile, IntegrationRuntime, ProfileCredentials, ProfileParameters, http_client,
};
use crate::{
    domain::{
        ApiError,
        integration::{invalid, is_identifier},
    },
    proto::admin::v1::IntegrationProvider,
};

const FIXTURE_SUCCESS_TARGET: &str = "+8613800000000";
const FIXTURE_FAILURE_TARGET: &str = "+8613900000000";
const MAX_ALLOWED_TARGETS: usize = 64;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum SmsError {
    Rejected,
    Unavailable,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum SmsOutcome {
    Succeeded,
    Failed,
}

/// One pre-approved recipient and the data required by the vendor's SMS template.
pub(crate) struct SmsSubmission<'a> {
    pub(crate) target: &'a str,
    pub(crate) template_id: &'a str,
    pub(crate) variables: &'a [(String, String)],
    pub(crate) record_id: &'a str,
}

impl fmt::Debug for SmsSubmission<'_> {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("SmsSubmission")
            .finish_non_exhaustive()
    }
}

pub(super) struct SmsConnection<'a> {
    pub(super) region: &'a str,
    pub(super) access_key_id: &'a str,
    pub(super) secret_access_key: &'a str,
    pub(super) session_token: Option<&'a str>,
    pub(super) sign_name: &'a str,
    pub(super) sdk_app_id: Option<&'a str>,
}

impl fmt::Debug for SmsConnection<'_> {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("SmsConnection")
            .field("region", &self.region)
            .finish_non_exhaustive()
    }
}

pub(super) struct SmsProfile {
    sign_name: String,
    sdk_app_id: Option<String>,
    allowed_test_numbers: HashSet<String>,
}

impl fmt::Debug for SmsProfile {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.debug_struct("SmsProfile").finish_non_exhaustive()
    }
}

impl SmsProfile {
    pub(super) fn from_input(
        provider: IntegrationProvider,
        sign_name: Option<String>,
        sdk_app_id: Option<String>,
        numbers: Option<Vec<String>>,
        credentials: &ProfileCredentials,
    ) -> Result<Self> {
        let sign_name = sign_name
            .filter(|name| {
                (1..=128).contains(&name.len())
                    && name.trim() == name
                    && !name.chars().any(char::is_control)
            })
            .ok_or_else(|| anyhow!("invalid or missing integration field signName"))?;
        if provider == IntegrationProvider::TencentSms {
            ensure!(
                sdk_app_id.as_ref().is_some_and(|id| {
                    (1..=32).contains(&id.len()) && id.bytes().all(|byte| byte.is_ascii_digit())
                }),
                "invalid or missing integration field sdkAppId"
            );
        } else {
            ensure!(
                sdk_app_id.is_none(),
                "sdkAppId is only valid for Tencent SMS"
            );
        }
        ensure!(
            credentials
                .access_key_id
                .expose_secret()
                .bytes()
                .all(|byte| { byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_') }),
            "invalid integration access key ID"
        );
        let numbers = numbers
            .filter(|numbers| (1..=MAX_ALLOWED_TARGETS).contains(&numbers.len()))
            .ok_or_else(|| anyhow!("invalid or missing integration field allowedTestNumbers"))?;
        let mut allowed_test_numbers = HashSet::with_capacity(numbers.len());
        for number in numbers {
            let number = normalize_target(&number)
                .ok_or_else(|| anyhow!("invalid integration field allowedTestNumbers"))?;
            ensure!(
                allowed_test_numbers.insert(number),
                "duplicate integration test SMS number"
            );
        }
        Ok(Self {
            sign_name,
            sdk_app_id,
            allowed_test_numbers,
        })
    }

    pub(super) fn fixture(provider: IntegrationProvider) -> Self {
        Self {
            sign_name: "fixture".to_owned(),
            sdk_app_id: (provider == IntegrationProvider::TencentSms)
                .then(|| "1400000000".to_owned()),
            allowed_test_numbers: [
                FIXTURE_SUCCESS_TARGET.to_owned(),
                FIXTURE_FAILURE_TARGET.to_owned(),
            ]
            .into(),
        }
    }
}

impl IntegrationProfile {
    fn sms_profile(&self) -> Option<&SmsProfile> {
        match &self.parameters {
            ProfileParameters::DomesticSms(profile) => Some(profile),
            _ => None,
        }
    }

    fn sms_connection(&self) -> Result<SmsConnection<'_>, SmsError> {
        let sms = self.sms_profile().ok_or(SmsError::Rejected)?;
        Ok(SmsConnection {
            region: &self.region,
            access_key_id: self.credentials.access_key_id.expose_secret(),
            secret_access_key: self.credentials.secret_access_key.expose_secret(),
            session_token: self
                .credentials
                .session_token
                .as_ref()
                .map(ExposeSecret::expose_secret),
            sign_name: &sms.sign_name,
            sdk_app_id: sms.sdk_app_id.as_deref(),
        })
    }
}

impl IntegrationRuntime {
    /// Normalizes a mainland number and enforces the configured test recipient allowlist.
    ///
    /// # Errors
    ///
    /// Returns a field error if the profile, number format, or allowlist check fails.
    pub(crate) fn domestic_sms_target(
        &self,
        profile: &IntegrationProfile,
        input: &str,
    ) -> Result<String, ApiError> {
        let profile = self
            .find_profile(profile.provider, &profile.alias)
            .and_then(IntegrationProfile::sms_profile)
            .ok_or_else(|| invalid("credentialRef", "unknown"))?;
        let number = normalize_target(input).ok_or_else(|| invalid("target", "invalid"))?;
        if !profile.allowed_test_numbers.contains(&number) {
            return Err(invalid("target", "not_in_sms_test_allowlist"));
        }
        Ok(number)
    }

    /// Submits one test SMS through the configured vendor.
    ///
    /// # Errors
    ///
    /// Returns a rejection or provider unavailability without leaking recipient metadata.
    pub(crate) async fn send_domestic_sms(
        &self,
        profile: &IntegrationProfile,
        request: &SmsSubmission<'_>,
        now: OffsetDateTime,
    ) -> Result<String, SmsError> {
        let target = self
            .domestic_sms_target(profile, request.target)
            .map_err(|_| SmsError::Rejected)?;
        if !is_identifier(request.record_id, 64) {
            return Err(SmsError::Rejected);
        }
        if self.fixtures.is_some() {
            #[cfg(test)]
            if let Some(challenge) = request.record_id.strip_prefix("scene-")
                && let Some((_, code)) = request.variables.iter().find(|(name, _)| name == "code")
                && let Some(fixtures) = &self.fixtures
            {
                let mut fixtures = fixtures.lock().map_err(|_| SmsError::Unavailable)?;
                if fixtures.sms_test_codes.len() >= super::MAX_FIXTURE_EVENTS {
                    fixtures.sms_test_codes.clear();
                }
                fixtures
                    .sms_test_codes
                    .insert(challenge.to_owned(), SecretString::from(code.clone()));
            }
            return Ok(format!(
                "{}{}",
                fixture_prefix(profile.provider),
                request.record_id
            ));
        }
        let connection = profile.sms_connection()?;
        let client = self.domestic_sms.as_ref().ok_or(SmsError::Unavailable)?;
        let _permit = http_client::try_permit().ok_or(SmsError::Unavailable)?;
        let SmsSubmission {
            template_id,
            variables,
            record_id,
            ..
        } = request;
        match profile.provider {
            IntegrationProvider::AliyunSms => {
                aliyun::send(
                    client,
                    &connection,
                    &target,
                    template_id,
                    variables,
                    record_id,
                    now,
                )
                .await
            }
            IntegrationProvider::TencentSms => {
                tencent::send(
                    client,
                    &connection,
                    &target,
                    template_id,
                    variables,
                    record_id,
                    now,
                )
                .await
            }
            _ => Err(SmsError::Rejected),
        }
    }

    /// Polls the configured vendor for the original message's terminal test receipt.
    ///
    /// # Errors
    ///
    /// Returns a rejection or provider unavailability without leaking recipient metadata.
    pub(crate) async fn domestic_sms_receipt(
        &self,
        profile: &IntegrationProfile,
        target: &str,
        message_id: &str,
        occurred_at: OffsetDateTime,
        now: OffsetDateTime,
    ) -> Result<Option<SmsOutcome>, SmsError> {
        let target = self
            .domestic_sms_target(profile, target)
            .map_err(|_| SmsError::Rejected)?;
        if self.fixtures.is_some() {
            let known_format = message_id
                .strip_prefix(fixture_prefix(profile.provider).as_str())
                .is_some_and(|id| is_identifier(id, 64));
            return Ok(known_format.then_some(if target == FIXTURE_FAILURE_TARGET {
                SmsOutcome::Failed
            } else {
                SmsOutcome::Succeeded
            }));
        }
        let connection = profile.sms_connection()?;
        let client = self.domestic_sms.as_ref().ok_or(SmsError::Unavailable)?;
        let _permit = http_client::try_permit().ok_or(SmsError::Unavailable)?;
        match profile.provider {
            IntegrationProvider::AliyunSms => {
                aliyun::receipt(client, &connection, &target, message_id, occurred_at, now).await
            }
            IntegrationProvider::TencentSms => {
                tencent::receipt(client, &connection, &target, message_id, occurred_at, now).await
            }
            _ => Err(SmsError::Rejected),
        }
    }
}

fn fixture_prefix(provider: IntegrationProvider) -> String {
    format!("fixture-{}-", provider.as_str_name())
}

fn normalize_target(input: &str) -> Option<String> {
    let digits = input.strip_prefix("+86").unwrap_or(input);
    (digits.len() == 11
        && digits.starts_with('1')
        && digits.bytes().all(|byte| byte.is_ascii_digit()))
    .then(|| format!("+86{digits}"))
}

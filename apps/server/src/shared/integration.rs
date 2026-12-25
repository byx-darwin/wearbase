//! Provider configuration and result types shared by storage and messaging.

use crate::{
    domain::{ApiError, BusinessCode, Permission, invalid},
    proto::admin::v1::{IntegrationProvider, SmtpConnectionInput, StorageConnectionInput},
};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum IntegrationFamily {
    Storage,
    Notification,
}

impl IntegrationFamily {
    pub(crate) fn config_permission(self) -> Permission {
        match self {
            Self::Storage => Permission::StorageConfigure,
            Self::Notification => Permission::NotificationConfigure,
        }
    }

    pub(crate) fn test_permission(self) -> Permission {
        match self {
            Self::Storage => Permission::StorageTest,
            Self::Notification => Permission::NotificationTest,
        }
    }

    pub(crate) fn read_permission(self) -> Permission {
        match self {
            Self::Storage => Permission::StorageRead,
            Self::Notification => Permission::NotificationRead,
        }
    }

    pub(crate) fn code(self) -> &'static str {
        match self {
            Self::Storage => "storage",
            Self::Notification => "notification",
        }
    }

    pub(crate) fn provider(self, raw: i32) -> Result<IntegrationProvider, ApiError> {
        let provider =
            IntegrationProvider::try_from(raw).map_err(|_| invalid("provider", "invalid"))?;
        if provider.family() != Some(self) {
            return Err(invalid("provider", "invalid"));
        }
        Ok(provider)
    }
}

impl IntegrationProvider {
    pub(crate) fn family(self) -> Option<IntegrationFamily> {
        match self {
            Self::Oss | Self::Cos => Some(IntegrationFamily::Storage),
            Self::AwsSms | Self::AmazonSes | Self::AliyunSms | Self::TencentSms | Self::Smtp => {
                Some(IntegrationFamily::Notification)
            }
            Self::Unspecified => None,
        }
    }

    pub(crate) fn is_domestic_sms(self) -> bool {
        matches!(self, Self::AliyunSms | Self::TencentSms)
    }
}

#[derive(Debug, Clone, Copy)]
pub(crate) struct IntegrationChange<'a> {
    pub(crate) provider: IntegrationProvider,
    pub(crate) credential_ref: &'a str,
    pub(crate) revision: i64,
}

#[derive(Clone, Copy)]
pub(crate) enum ManagedConnection<'a> {
    Storage(&'a StorageConnectionInput),
    Smtp(&'a SmtpConnectionInput),
}

impl<'a> ManagedConnection<'a> {
    pub(crate) fn from_inputs(
        storage: Option<&'a StorageConnectionInput>,
        smtp: Option<&'a SmtpConnectionInput>,
    ) -> Result<Option<Self>, ApiError> {
        match (storage, smtp) {
            (None, None) => Ok(None),
            (Some(input), None) => Ok(Some(Self::Storage(input))),
            (None, Some(input)) => Ok(Some(Self::Smtp(input))),
            (Some(_), Some(_)) => Err(invalid("smtpConnection", "conflicting_connection")),
        }
    }

    pub(crate) fn has_credentials(self) -> bool {
        match self {
            Self::Storage(input) => input.credentials.is_some(),
            Self::Smtp(input) => input.credentials.is_some(),
        }
    }
}

impl<'a> IntegrationChange<'a> {
    pub(crate) fn new(
        provider: IntegrationProvider,
        credential_ref: &'a str,
        revision: i64,
    ) -> Result<Self, ApiError> {
        if !is_identifier(credential_ref, 48) {
            return Err(invalid("credentialRef", "invalid"));
        }
        if revision < 0 {
            return Err(invalid("expectedRevision", "invalid"));
        }
        Ok(Self {
            provider,
            credential_ref,
            revision,
        })
    }

    pub(crate) fn next_revision(self, current: i64) -> Result<i64, ApiError> {
        if current != self.revision {
            return Err(ApiError::new(BusinessCode::RevisionConflict));
        }
        current.checked_add(1).ok_or_else(ApiError::internal)
    }
}

#[derive(Debug, Default, Clone)]
pub(crate) struct ChannelConfig {
    pub(crate) credential_ref: String,
    pub(crate) revision: i64,
    pub(crate) managed_ciphertext: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ResultStatus {
    Pending,
    Accepted,
    Succeeded,
    Failed,
}

impl ResultStatus {
    pub(crate) fn code(self) -> &'static str {
        match self {
            Self::Pending => "PENDING",
            Self::Accepted => "ACCEPTED",
            Self::Succeeded => "SUCCEEDED",
            Self::Failed => "FAILED",
        }
    }

    pub(crate) fn from_code(value: &str) -> Result<Self, ApiError> {
        match value {
            "PENDING" => Ok(Self::Pending),
            "ACCEPTED" => Ok(Self::Accepted),
            "SUCCEEDED" => Ok(Self::Succeeded),
            "FAILED" => Ok(Self::Failed),
            _ => Err(ApiError::new(BusinessCode::ServiceUnavailable)),
        }
    }
}

#[derive(Debug, Clone)]
pub(crate) struct SendBinding {
    pub(crate) key: Option<String>,
    pub(crate) digest: String,
}

#[derive(Debug, Clone)]
pub(crate) struct TestResult {
    pub(crate) send: Option<SendBinding>,
    pub(crate) id: String,
    pub(crate) provider: IntegrationProvider,
    pub(crate) operation: String,
    pub(crate) status: ResultStatus,
    pub(crate) target: String,
    pub(crate) reason: Option<String>,
    pub(crate) occurred_at: i64,
    pub(crate) credential_ref: String,
    pub(crate) message_id: Option<String>,
    pub(crate) sms_target_ciphertext: Option<String>,
}

pub(crate) fn is_identifier(value: &str, maximum: usize) -> bool {
    !value.is_empty()
        && value.len() <= maximum
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_')
}

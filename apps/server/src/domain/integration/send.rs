//! Stable notification identities shared by `ProtoJSON` and binary protobuf.

use std::collections::BTreeMap;

use secrecy::zeroize::Zeroizing;
use sha2::{Digest, Sha256};

use super::{invalid, sms_test};
use crate::{domain::ApiError, proto::admin::v1::SendTestNotificationRequest};

/// Legacy callers cannot distinguish a retry from an intentional repeat.
pub(crate) const LEGACY_SECONDS: i64 = 60;

#[derive(Debug, Clone)]
pub(crate) struct Binding {
    pub(crate) key: Option<String>,
    pub(crate) digest: String,
}

impl Binding {
    pub(crate) fn new(
        secret: &str,
        actor: &str,
        request: &SendTestNotificationRequest,
        canonical_target: &str,
    ) -> Result<Self, ApiError> {
        let key = request
            .idempotency_key
            .as_deref()
            .map(|key| {
                if !sms_test::valid_id(key) {
                    return Err(invalid("idempotencyKey", "invalid"));
                }
                // A deployment key rotation must never turn a retry into a fresh send.
                let scope = serde_json::to_vec(&("NotificationService/SendTest", actor, key))
                    .map_err(|_| ApiError::internal())?;
                Ok(hex::encode(Sha256::digest(scope)))
            })
            .transpose()?;
        // Sort protobuf map entries and frame all fields, including embedded NULs.
        // Key the digest so a database dump cannot be used to guess phone numbers.
        let variables: BTreeMap<_, _> = request.variables.iter().collect();
        let payload = Zeroizing::new(
            serde_json::to_string(&(
                actor,
                request.provider,
                &request.template_id,
                canonical_target,
                variables,
            ))
            .map_err(|_| ApiError::internal())?,
        );
        let digest = sms_test::digest(secret, &["notification-send-v1", &payload])?;
        Ok(Self { key, digest })
    }

    pub(crate) fn check(&self, other: &Self) -> Result<(), ApiError> {
        if self.digest != other.digest {
            return Err(invalid("idempotencyKey", "reused"));
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_should_bind_actor_and_sorted_content_independently_of_map_order() -> anyhow::Result<()>
    {
        let mut request = SendTestNotificationRequest {
            idempotency_key: Some("c".repeat(32)),
            ..Default::default()
        };
        request.variables.insert("one".into(), "a\0b".into());
        request.variables.insert("two".into(), "c".into());
        let bind = |actor, request: &SendTestNotificationRequest| {
            Binding::new("fixture", actor, request, "target")
        };
        let first = bind("alice", &request)?;
        let other = bind("bob", &request)?;
        assert_ne!(first.key, other.key);
        assert_ne!(first.digest, other.digest);
        request.variables.clear();
        request.variables.insert("two".into(), "c".into());
        request.variables.insert("one".into(), "a\0b".into());
        first.check(&bind("alice", &request)?)?;
        request.variables.insert("one".into(), "a".into());
        assert!(first.check(&bind("alice", &request)?).is_err());
        Ok(())
    }
}

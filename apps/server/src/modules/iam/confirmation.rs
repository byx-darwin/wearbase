//! Short-lived, single-use confirmation tokens for sensitive writes.
//!
//! A confirmation binds a token to the exact method, target, full change, and
//! revision the user previewed. The token is consumed atomically with the write
//! it authorizes, so a captured or replayed token cannot authorize a different
//! change.

use std::{borrow::Cow, collections::HashMap, fmt};

use data_encoding::HEXLOWER;
use rustls::{SupportedCipherSuite, crypto::ring::cipher_suite::TLS13_AES_128_GCM_SHA256};
use subtle::ConstantTimeEq;
use time::OffsetDateTime;

use crate::domain::{ApiError, BusinessCode};

// Step-up and alert credentials are indexed by digest. A stored key cannot be submitted
// as a credential, and an existing confirmation keeps its original format.
pub(crate) fn confirmation_key<'a>(method: &str, value: &'a str) -> Result<Cow<'a, str>, ApiError> {
    if !(method.starts_with("step_up.") || method.starts_with("ObservabilityService/")) {
        return Ok(Cow::Borrowed(value));
    }
    Ok(Cow::Owned(credential_digest(value)?))
}

pub(crate) fn credential_digest(value: &str) -> Result<String, ApiError> {
    let SupportedCipherSuite::Tls13(suite) = TLS13_AES_128_GCM_SHA256 else {
        return Err(ApiError::new(BusinessCode::InternalError));
    };
    Ok(HEXLOWER.encode(suite.common.hash_provider.hash(value.as_bytes()).as_ref()))
}

/// A pending confirmation awaiting explicit user approval.
#[derive(Clone)]
pub struct Confirmation {
    /// Opaque single-use token returned to the client.
    pub token: String,
    /// UTC expiry; after this the token is rejected as expired.
    pub expires_at: OffsetDateTime,
    /// The formal session credential the confirmation was issued to.
    pub session: String,
    /// The write method this token authorizes.
    pub method: String,
    /// The target object id (role or user).
    pub target: String,
    /// The canonical serialized change the user previewed.
    pub change: String,
    /// The revision the change was previewed against.
    pub revision: i64,
}

impl fmt::Debug for Confirmation {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("Confirmation")
            .field("expires_at", &self.expires_at)
            .field("method", &self.method)
            .field("target", &self.target)
            .field("revision", &self.revision)
            .finish_non_exhaustive()
    }
}

/// Stores and consumes confirmation tokens in memory.
#[derive(Default)]
pub struct ConfirmationService {
    pending: HashMap<String, Confirmation>,
}

impl fmt::Debug for ConfirmationService {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("ConfirmationService")
            .field("pending_count", &self.pending.len())
            .finish()
    }
}

impl ConfirmationService {
    /// Creates an empty confirmation store.
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// Issues a confirmation token bound to `session`, `method`, `target`,
    /// `change`, and `revision`, expiring at `expires_at`.
    ///
    /// # Errors
    ///
    /// Returns [`ApiError::internal`] when the operating system RNG fails.
    pub fn issue(
        &mut self,
        session: &str,
        method: &str,
        target: &str,
        change: &str,
        revision: i64,
        expires_at: OffsetDateTime,
    ) -> Result<Confirmation, ApiError> {
        let token = crate::shared::random::random_hex(16)?;
        let confirmation = Confirmation {
            token: token.clone(),
            expires_at,
            session: session.to_owned(),
            method: method.to_owned(),
            target: target.to_owned(),
            change: change.to_owned(),
            revision,
        };
        let key = confirmation_key(method, &token)?.into_owned();
        let stored = Confirmation {
            token: key.clone(),
            session: confirmation_key(method, session)?.into_owned(),
            ..confirmation.clone()
        };
        self.pending.insert(key, stored);
        Ok(confirmation)
    }

    /// Validates and consumes a confirmation token for `session`, `method`,
    /// `target`, `change`, and `revision`.
    ///
    /// # Errors
    ///
    /// Returns a `confirmation_required` error when the token is absent,
    /// expired, or does not match the pending change or session; returns
    /// `revision_conflict` when the revision moved on.
    #[allow(
        clippy::too_many_arguments,
        reason = "confirmation binding needs session, method, target, change, and revision"
    )]
    pub fn consume(
        &mut self,
        token: &str,
        session: &str,
        method: &str,
        target: &str,
        change: &str,
        revision: i64,
        now: OffsetDateTime,
    ) -> Result<(), ApiError> {
        let result = self.check(token, session, method, target, change, revision, now);
        let key = confirmation_key(method, token)?;
        if result.is_ok()
            || result
                .as_ref()
                .is_err_and(|error| error.code() == BusinessCode::RevisionConflict)
            || self
                .pending
                .get(key.as_ref())
                .is_some_and(|pending| pending.expires_at <= now)
        {
            self.pending.remove(key.as_ref());
        }
        result
    }

    /// Checks a token without consuming it, for a write with multiple prerequisites.
    #[allow(
        clippy::too_many_arguments,
        reason = "all operation bindings must agree"
    )]
    pub(crate) fn check(
        &self,
        token: &str,
        session: &str,
        method: &str,
        target: &str,
        change: &str,
        revision: i64,
        now: OffsetDateTime,
    ) -> Result<(), ApiError> {
        let key = confirmation_key(method, token)?;
        let session = confirmation_key(method, session)?;
        let pending = self
            .pending
            .get(key.as_ref())
            .ok_or_else(|| ApiError::new(BusinessCode::ConfirmationRequired))?;
        if pending.expires_at <= now
            || !bool::from(pending.session.as_bytes().ct_eq(session.as_bytes()))
            || pending.method != method
            || pending.target != target
            || pending.change != change
        {
            return Err(ApiError::new(BusinessCode::ConfirmationRequired));
        }
        if pending.revision != revision {
            return Err(ApiError::new(BusinessCode::RevisionConflict));
        }
        Ok(())
    }

    pub(crate) fn revoke_step_up(&mut self, session_keys: &std::collections::HashSet<String>) {
        self.pending.retain(|_, pending| {
            !pending.method.starts_with("step_up.") || !session_keys.contains(&pending.session)
        });
    }

    /// Drops any token past its expiry.
    pub fn prune(&mut self, now: OffsetDateTime) {
        self.pending.retain(|_, pending| pending.expires_at > now);
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn test_should_store_monitor_confirmation_and_session_by_digest() -> Result<(), super::ApiError>
    {
        for method in [
            "ObservabilityService/SaveAlertRule",
            "ObservabilityService/SetAlertRuleEnabled",
        ] {
            let value = "opaque-value";
            assert_eq!(
                super::confirmation_key(method, value)?,
                super::credential_digest(value)?
            );
        }
        Ok(())
    }
}

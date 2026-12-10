//! Short-lived, single-use confirmation tokens for sensitive writes.
//!
//! A confirmation binds a token to the exact method, target, full change, and
//! revision the user previewed. The token is consumed atomically with the write
//! it authorizes, so a captured or replayed token cannot authorize a different
//! change.

use std::collections::HashMap;

use time::OffsetDateTime;

use crate::domain::{ApiError, BusinessCode};

/// A pending confirmation awaiting explicit user approval.
#[derive(Debug, Clone)]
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

/// Stores and consumes confirmation tokens in memory.
#[derive(Debug, Default)]
pub struct ConfirmationService {
    pending: HashMap<String, Confirmation>,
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
        let token = crate::domain::totp::random_hex(16)?;
        let confirmation = Confirmation {
            token: token.clone(),
            expires_at,
            session: session.to_owned(),
            method: method.to_owned(),
            target: target.to_owned(),
            change: change.to_owned(),
            revision,
        };
        self.pending.insert(token, confirmation.clone());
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
        let Some(pending) = self.pending.get(token) else {
            return Err(ApiError::new(BusinessCode::ConfirmationRequired));
        };
        if pending.expires_at <= now {
            self.pending.remove(token);
            return Err(ApiError::new(BusinessCode::ConfirmationRequired));
        }
        if pending.session != session
            || pending.method != method
            || pending.target != target
            || pending.change != change
        {
            return Err(ApiError::new(BusinessCode::ConfirmationRequired));
        }
        if pending.revision != revision {
            self.pending.remove(token);
            return Err(ApiError::new(BusinessCode::RevisionConflict));
        }
        self.pending.remove(token);
        Ok(())
    }

    /// Drops any token past its expiry.
    pub fn prune(&mut self, now: OffsetDateTime) {
        self.pending.retain(|_, pending| pending.expires_at > now);
    }
}

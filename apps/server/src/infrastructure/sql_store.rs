//! Shared PostgreSQL transactions, write locks and authorization.
//!
//! The durable domain data (applications, users, roles, role/permission and
//! user/role junctions, and encrypted TOTP bindings) plus sessions and
//! confirmations live in PostgreSQL so they survive restarts. Short-term login
//! state (login states, application proofs, and login challenges) is delegated
//! to [`crate::short_term::ShortTermStore`], which is Redis-backed in
//! multi-instance deployments per the cross-module contract.
//!
//! Sensitive writes run inside a database transaction so authorization
//! re-checks, confirmation consumption, and the writes they guard commit or
//! roll back together.

mod integration;

mod sessions;

pub(crate) use integration::unavailable;
use time::OffsetDateTime;

use crate::{
    domain::{ApiError, BusinessCode, Confirmation, confirmation_key},
    short_term::ShortTermStore,
    store::{ConfirmationConsume, SensitiveWrite, WriteAuth},
};

/// The transaction-scoped PostgreSQL advisory lock key that serializes every
/// sensitive write, including `Review`, `AssignRole` and `SetRolePermissions`.
///
/// A single key is the shared coordination rule between writes that *use* an
/// authorization and writes that *change* an authorization: every sensitive
/// write acquires this lock before reading the operator's live permission set
/// or the grantable target role, so a revocation, role-narrowing, or logout
/// cannot interleave with an in-flight write. A single lock also rules out
/// row-lock deadlocks that could otherwise arise when two transactions lock
/// the operator's roles and the target role in a different order.
const SENSITIVE_WRITE_LOCK_KEY: i64 = 0x5745_4152_4241_5345; // "WEARBASE"

/// A shared, cloneable handle to the PostgreSQL-backed store.
#[derive(Debug, Clone)]
pub struct SqlStore {
    short_term: ShortTermStore,
}

impl Default for SqlStore {
    fn default() -> Self {
        Self::new(ShortTermStore::memory())
    }
}

#[allow(
    clippy::missing_errors_doc,
    reason = "every method maps database failures to the same `service_unavailable` error; the \
              module-level documentation states the fail-closed contract"
)]
impl SqlStore {
    /// Creates a store bound to the application's default database connection
    /// and the given short-term state backend.
    #[must_use]
    pub fn new(short_term: ShortTermStore) -> Self {
        Self { short_term }
    }

    pub(crate) async fn consume_sensitive_write(
        &self,
        write: SensitiveWrite<'_>,
    ) -> Result<(), ApiError> {
        if let Some(confirmation) = write.confirmation {
            self.consume_write_token(
                &confirmation,
                write.clock.now_utc(),
                BusinessCode::ConfirmationRequired,
            )
            .await?;
        }
        Ok(())
    }

    async fn consume_write_token(
        &self,
        binding: &ConfirmationConsume<'_>,
        now: OffsetDateTime,
        reason: BusinessCode,
    ) -> Result<(), ApiError> {
        use laravel::db;
        if binding.token.is_empty() {
            return Err(ApiError::new(reason));
        }
        let key = confirmation_key(binding.method, binding.token)?;
        let session_key = confirmation_key(binding.method, binding.session)?;
        let key: &str = &key;
        let session_key: &str = &session_key;
        let now_unix = now.unix_timestamp();
        let removed = db::query!(
            "DELETE FROM admin_confirmations WHERE token = {key} AND session = {session_key} AND \
             method = {binding.method} AND target = {binding.target} AND change = \
             {binding.change} AND revision = {binding.revision} AND expires_at > {now_unix}"
        )
        .delete()
        .await
        .map_err(|_| ApiError::new(BusinessCode::ServiceUnavailable))?;
        if removed == 0 {
            return Err(ApiError::new(reason));
        }
        Ok(())
    }

    // Shared by login and step-up so the last accepted time step always moves forward.
    /// Issues a confirmation token bound to the issuing session.
    ///
    /// # Errors
    ///
    /// Returns `internal_error` on RNG failure or `service_unavailable` on
    /// database failure.
    pub async fn issue_confirmation(
        &self,
        session: &str,
        method: &str,
        target: &str,
        change: &str,
        revision: i64,
        expires_at: OffsetDateTime,
    ) -> Result<Confirmation, ApiError> {
        use laravel::db;
        let token = crate::shared::random::random_hex(16)?;
        let key = confirmation_key(method, &token)?;
        let session_key = confirmation_key(method, session)?;
        let key: &str = &key;
        let session_key: &str = &session_key;
        let expires_at = expires_at.unix_timestamp();
        db::query!(
            "INSERT INTO admin_confirmations (token, session, method, target, change, revision, \
             expires_at) VALUES ({key}, {session_key}, {method}, {target}, {change}, {revision}, \
             {expires_at})"
        )
        .insert()
        .await
        .map_err(|_| ApiError::new(BusinessCode::ServiceUnavailable))?;
        Ok(Confirmation {
            token,
            expires_at: OffsetDateTime::from_unix_timestamp(expires_at)
                .unwrap_or(OffsetDateTime::UNIX_EPOCH),
            session: session.to_owned(),
            method: method.to_owned(),
            target: target.to_owned(),
            change: change.to_owned(),
            revision,
        })
    }

    /// Re-verifies a sensitive write's authorization inside the current
    /// database transaction: the presenting session must still exist and not be
    /// expired (locking the session row so a concurrent logout serializes
    /// against this write), it must belong to the operator, and the operator's
    /// live permission set must still contain every required permission.
    ///
    /// The transaction-scoped advisory lock acquired first is the common
    /// coordination rule shared by every authorization-using and
    /// authorization-changing write, so a concurrent role change, revocation, or
    /// grant cannot be read past by the permission query below.
    ///
    /// # Errors
    ///
    /// Returns `unauthenticated`, `session_expired`, `permission_denied`, or
    /// `service_unavailable`.
    pub(crate) async fn authorize(
        &self,
        auth: &WriteAuth<'_>,
        now: OffsetDateTime,
    ) -> Result<(), ApiError> {
        self.lock_sensitive_write().await?;
        self.authorize_locked(auth, now).await
    }

    pub(crate) async fn authorize_locked(
        &self,
        auth: &WriteAuth<'_>,
        now: OffsetDateTime,
    ) -> Result<(), ApiError> {
        use laravel::db;
        let now_unix = now.unix_timestamp();
        let row = db::query!(
            "SELECT user_id FROM admin_sessions WHERE token = {auth.session_token} AND expires_at \
             > {now_unix} FOR UPDATE"
        )
        .use_write_connection()
        .select_one()
        .await
        .map_err(|_| ApiError::new(BusinessCode::ServiceUnavailable))?;
        let Some(row) = row else {
            return Err(ApiError::new(BusinessCode::Unauthenticated));
        };
        let user_id: String = row
            .try_get::<String>("user_id")
            .map_err(|_| ApiError::new(BusinessCode::ServiceUnavailable))?;
        if user_id != auth.operator_user_id {
            return Err(ApiError::new(BusinessCode::Unauthenticated));
        }
        let permissions = self.permissions_for_user(&user_id).await?;
        if !auth
            .required
            .iter()
            .all(|permission| permissions.contains(permission))
        {
            return Err(ApiError::new(BusinessCode::PermissionDenied));
        }
        Ok(())
    }

    /// Whether `operator_user_id` holds every permission `role_id` grants.
    ///
    /// # Errors
    ///
    /// Returns `service_unavailable` when either permission set cannot be read.
    /// Acquires the transaction-scoped advisory lock that serializes every
    /// sensitive write. Held until the surrounding transaction commits or rolls
    /// back, so a concurrent `Review`, `AssignRole`, or `SetRolePermissions`
    /// cannot interleave its authorization read with another's change.
    ///
    /// # Errors
    ///
    /// Returns `service_unavailable` when the lock cannot be acquired, so a
    /// degraded coordination path fails closed.
    pub(crate) async fn lock_sensitive_write(&self) -> Result<(), ApiError> {
        use laravel::db;
        let _: Option<bool> =
            db::query!("SELECT pg_advisory_xact_lock({SENSITIVE_WRITE_LOCK_KEY}) IS NULL")
                .use_write_connection()
                .scalar()
                .await
                .map_err(|_| ApiError::new(BusinessCode::ServiceUnavailable))?;
        Ok(())
    }
}

/// Recovers the domain [`ApiError`] a transaction callback returned (wrapped in
/// a [`laravel::Error`] by `db::transaction`), or maps any other failure — a
/// database or transport error — to `service_unavailable` so it fails closed.
pub(crate) fn recover_api_error(error: &laravel::Error) -> ApiError {
    error
        .downcast_ref::<ApiError>()
        .cloned()
        .unwrap_or_else(|| ApiError::new(BusinessCode::ServiceUnavailable))
}

/// Whether a query returning `limit + 1` rows has a next page, and the page rows.
pub(crate) fn trim_page<T>(rows: Vec<T>, page_size: usize) -> (bool, Vec<T>) {
    let has_more = rows.len() > page_size;
    let rows = rows.into_iter().take(page_size).collect();
    (has_more, rows)
}

/// The next opaque cursor, empty on the last page.
pub(crate) fn cursor(offset: usize, page_size: usize, has_more: bool) -> String {
    if has_more {
        offset.saturating_add(page_size).to_string()
    } else {
        String::new()
    }
}

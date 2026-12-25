//! Durable sessions and single-use authentication state. Database failures fail closed.

use secrecy::SecretString;
use time::OffsetDateTime;

use super::{SqlStore, recover_api_error};
use crate::{
    domain::{ApiError, BusinessCode, Permission, TotpSecret},
    modules::identity::totp::Check,
    store::{ChallengePurpose, SessionLookup, SessionRecord, TotpBinding, TotpVerification},
};

impl SqlStore {
    pub(crate) async fn load_challenge(
        &self,
        id: &str,
        now: OffsetDateTime,
    ) -> Result<Option<crate::store::ChallengeRecord>, ApiError> {
        self.short_term.challenge(id, now).await
    }

    pub(crate) async fn remove_challenge(&self, id: &str) -> Result<(), ApiError> {
        self.short_term.remove_challenge(id).await
    }

    // Login reads need the same row lock so an old code checked before a
    // rotation can never record a step against the newly installed secret.
    pub(crate) async fn lock_totp_binding(&self, user_id: &str) -> Result<(), ApiError> {
        use laravel::db;
        db::query!("SELECT user_id FROM totp_bindings WHERE user_id = {user_id} FOR UPDATE")
            .use_write_connection()
            .select_one()
            .await
            .map_err(super::unavailable)?
            .ok_or_else(|| ApiError::new(BusinessCode::ChallengeExpired))?;
        Ok(())
    }

    async fn record_totp_step(
        &self,
        user_id: &str,
        step: u64,
        now: OffsetDateTime,
        check: Check<'_>,
    ) -> Result<(), ApiError> {
        use laravel::db;
        let step = i64::try_from(step).map_err(|_| ApiError::new(BusinessCode::InternalError))?;
        let updated = db::query!(
            "UPDATE totp_bindings SET last_step = {step} WHERE user_id = {user_id} AND (last_step \
             IS NULL OR last_step < {step})"
        )
        .update()
        .await
        .map_err(|_| ApiError::new(BusinessCode::ServiceUnavailable))?;
        if updated == 0 {
            return Err(check.reject(now, "step_conflict"));
        }
        Ok(())
    }

    /// The provisioned user id for a subject that has been admitted.
    ///
    /// # Errors
    ///
    /// Returns `service_unavailable` when the database is unreachable.
    pub async fn admitted_user_id(&self, subject: &str) -> Result<Option<String>, ApiError> {
        use laravel::db;
        let row =
            db::query!("SELECT id FROM users WHERE subject = {subject} AND status = 'ACTIVE'")
                .select_one()
                .await
                .map_err(|_| ApiError::new(BusinessCode::ServiceUnavailable))?;
        Ok(row.and_then(|row| row.try_get::<String>("id").ok()))
    }

    /// Returns the active TOTP binding for a user, decrypting the stored secret.
    ///
    /// # Errors
    ///
    /// Returns `service_unavailable` when the database is unreachable or the
    /// stored secret cannot be decrypted.
    pub async fn totp_binding(&self, user_id: &str) -> Result<Option<TotpBinding>, ApiError> {
        use laravel::db;
        let row =
            db::query!("SELECT secret, last_step FROM totp_bindings WHERE user_id = {user_id}")
                .use_write_connection()
                .select_one()
                .await
                .map_err(|_| ApiError::new(BusinessCode::ServiceUnavailable))?;
        let Some(row) = row else {
            return Ok(None);
        };
        let ciphertext: String = row
            .try_get::<String>("secret")
            .map_err(|_| ApiError::new(BusinessCode::ServiceUnavailable))?;
        let secret = laravel::crypt::decrypt_string(&ciphertext)
            .map(SecretString::from)
            .map_err(|_| ApiError::new(BusinessCode::ServiceUnavailable))?;
        let last_step: Option<i64> = row
            .try_get::<Option<i64>>("last_step")
            .map_err(|_| ApiError::new(BusinessCode::ServiceUnavailable))?;
        Ok(Some(TotpBinding {
            secret,
            last_step: last_step.map(|step| u64::try_from(step).unwrap_or(0)),
        }))
    }

    /// Verifies a TOTP code against a challenge and commits the first-binding
    /// activation (or replay-prevention step) and a fresh formal session to
    /// PostgreSQL in one transaction, encrypted at rest.
    ///
    /// Single-consumption is enforced by the unique `totp_challenge_consumptions`
    /// key, inserted inside the same transaction that writes the binding/step and
    /// the session. Concurrent verifications of one challenge therefore serialise
    /// on that unique index and only one can ever issue a session. The Redis
    /// challenge removal after commit is best-effort cleanup: the database marker
    /// already guarantees single use, so a cleanup failure never withholds a
    /// committed session from the client.
    ///
    /// # Errors
    ///
    /// Returns `challenge_expired`, `application_not_approved`,
    /// `invalid_totp_code`, or `service_unavailable`.
    #[allow(
        clippy::too_many_lines,
        reason = "the verification, single-consumption marker, binding write, and session \
                  issuance must stay in one transaction and cannot be split"
    )]
    pub async fn verify_totp(
        &self,
        challenge: &str,
        code: &str,
        now: OffsetDateTime,
        session_expires_at: OffsetDateTime,
        request_id: &str,
    ) -> Result<TotpVerification, ApiError> {
        use laravel::db;

        // Read the (Redis-backed) challenge once. It is intentionally not
        // consumed here; single-consumption is enforced by the database marker
        // below, so two requests that both read a valid challenge can still only
        // issue one session.
        let challenge_record = self
            .load_challenge(challenge, now)
            .await?
            .ok_or_else(|| ApiError::new(BusinessCode::ChallengeExpired))?;

        if challenge_record.purpose != ChallengePurpose::Login {
            return Err(ApiError::new(BusinessCode::ChallengeExpired));
        }
        let now_unix = now.unix_timestamp();
        let session_expires_unix = session_expires_at.unix_timestamp();

        // Admission re-check, single-consumption marker, binding/time-step
        // write, and session issuance all commit in one transaction; a failure
        // rolls back every one of them.
        let (user_id, token, public_id, csrf_token, permissions, binding_was_required) =
            laravel::db::transaction(async move |_tx| {
                let row = db::query!(
                    "SELECT id FROM users WHERE subject = {challenge_record.subject}
                     AND status = 'ACTIVE' FOR UPDATE"
                )
                .use_write_connection()
                .select_one()
                .await
                .map_err(|_| ApiError::new(BusinessCode::ServiceUnavailable))?
                .ok_or_else(|| ApiError::new(BusinessCode::ApplicationNotApproved))?;
                let user_id: String = row
                    .try_get("id")
                    .map_err(|_| ApiError::new(BusinessCode::ServiceUnavailable))?;

                // Exactly one concurrent verification inserts this unique row.
                let consumed = db::query!(
                    "INSERT INTO totp_challenge_consumptions (challenge, user_id, consumed_at) \
                     VALUES ({challenge}, {user_id}, {now_unix}) ON CONFLICT (challenge) DO \
                     NOTHING"
                )
                .insert()
                .await
                .map_err(|_| ApiError::new(BusinessCode::ServiceUnavailable))?;
                if consumed.rows_affected() == 0 {
                    return Err(ApiError::new(BusinessCode::ChallengeExpired).into());
                }

                if challenge_record.binding_required {
                    let secret = challenge_record
                        .temp_secret
                        .as_ref()
                        .ok_or_else(|| ApiError::new(BusinessCode::ChallengeExpired))?;
                    let step =
                        Check::Enroll(request_id).verify(secret.secret(), code, now, None)?;
                    let ciphertext = laravel::crypt::encrypt_string(secret.secret())
                        .map_err(|_| ApiError::new(BusinessCode::ServiceUnavailable))?;
                    let step = i64::try_from(step).unwrap_or(i64::MAX);
                    // First binding must never overwrite an already-activated key.
                    let inserted = db::query!(
                        "INSERT INTO totp_bindings (user_id, secret, last_step) VALUES \
                         ({user_id}, {ciphertext}, {step}) ON CONFLICT (user_id) DO NOTHING"
                    )
                    .insert()
                    .await
                    .map_err(|_| ApiError::new(BusinessCode::ServiceUnavailable))?;
                    if inserted.rows_affected() == 0 {
                        return Err(ApiError::new(BusinessCode::ChallengeExpired).into());
                    }
                } else {
                    self.lock_totp_binding(&user_id).await?;
                    let binding = self
                        .totp_binding(&user_id)
                        .await?
                        .ok_or_else(|| ApiError::new(BusinessCode::ChallengeExpired))?;
                    let check = Check::Login(request_id);
                    let step = binding.fresh_step(code, now, check)?;
                    self.record_totp_step(&user_id, step, now, check).await?;
                }

                db::query!("UPDATE users SET last_login_at = {now_unix} WHERE id = {user_id}")
                    .update()
                    .await
                    .map_err(|_| ApiError::new(BusinessCode::ServiceUnavailable))?;
                let permissions = self.permissions_for_user(&user_id).await?;
                let token = crate::shared::random::random_hex(32)?;
                let public_id = crate::shared::random::random_hex(16)?;
                let csrf_token = crate::shared::random::random_hex(16)?;
                let codes = permission_codes(&permissions).join(",");
                db::query!(
                    "INSERT INTO admin_sessions (token, public_id, user_id, permissions, \
                     csrf_token, expires_at) VALUES ({token}, {public_id}, {user_id}, {codes}, \
                     {csrf_token}, {session_expires_unix})"
                )
                .insert()
                .await
                .map_err(|_| ApiError::new(BusinessCode::ServiceUnavailable))?;

                Ok((
                    user_id,
                    token,
                    public_id,
                    csrf_token,
                    permissions,
                    challenge_record.binding_required,
                ))
            })
            .await
            .map_err(|error| recover_api_error(&error))?;

        // Best-effort cleanup after commit. The database marker already enforces
        // single use, so a Redis cleanup failure must not turn a committed
        // verification into a 503 and withhold the session from the client.
        if let Err(error) = self.remove_challenge(challenge).await {
            log_cleanup_failure(&error, request_id);
        }

        Ok(TotpVerification {
            user_id,
            binding_was_required,
            session_token: token,
            session_id: public_id,
            csrf_token,
            permissions,
            expires_at: session_expires_at,
        })
    }

    // ── Short-term login state (delegated) ─────────────────────────────────

    /// Creates a login state and returns its token.
    ///
    /// # Errors
    ///
    /// Returns `internal_error` on RNG failure or `service_unavailable` when the
    /// shared short-term backend is unavailable.
    pub async fn create_login_state(
        &self,
        purpose: ChallengePurpose,
        browser_nonce: &str,
        expires_at: OffsetDateTime,
    ) -> Result<String, ApiError> {
        self.short_term
            .create_login_state(purpose, browser_nonce, expires_at)
            .await
    }

    /// Consumes a login state bound to `browser_nonce`.
    ///
    /// # Errors
    ///
    /// Returns `service_unavailable` when the shared short-term backend is
    /// unavailable.
    pub async fn consume_login_state(
        &self,
        token: &str,
        browser_nonce: &str,
        now: OffsetDateTime,
    ) -> Result<Option<ChallengePurpose>, ApiError> {
        self.short_term
            .consume_login_state(token, browser_nonce, now)
            .await
    }

    /// Creates an application proof and returns its token.
    ///
    /// # Errors
    ///
    /// Returns `internal_error` on RNG failure or `service_unavailable` when the
    /// shared short-term backend is unavailable.
    pub async fn create_proof(
        &self,
        subject: &str,
        expires_at: OffsetDateTime,
    ) -> Result<String, ApiError> {
        self.short_term.create_proof(subject, expires_at).await
    }

    /// Reads the proof's subject until expiry, including after submission.
    ///
    /// # Errors
    ///
    /// Returns `service_unavailable` if the short-term state lookup fails.
    pub async fn lookup_proof(
        &self,
        token: &str,
        now: OffsetDateTime,
    ) -> Result<Option<String>, ApiError> {
        self.short_term.lookup_proof(token, now).await
    }

    /// Claims the proof's single submission, retaining the subject for lookups.
    ///
    /// # Errors
    ///
    /// Returns `service_unavailable` when the shared short-term backend is
    /// unavailable.
    pub async fn consume_proof(
        &self,
        token: &str,
        now: OffsetDateTime,
    ) -> Result<Option<String>, ApiError> {
        self.short_term.consume_proof(token, now).await
    }

    /// Creates a login challenge and returns its token.
    ///
    /// # Errors
    ///
    /// Returns `internal_error` on RNG failure or `service_unavailable` when the
    /// shared short-term backend is unavailable.
    pub async fn create_challenge(
        &self,
        subject: &str,
        purpose: ChallengePurpose,
        binding_required: bool,
        expires_at: OffsetDateTime,
    ) -> Result<String, ApiError> {
        self.short_term
            .create_challenge(subject, purpose, binding_required, expires_at)
            .await
    }

    /// Returns or creates the temporary binding secret for a valid challenge.
    ///
    /// # Errors
    ///
    /// Returns `internal_error` on RNG failure or `service_unavailable` when the
    /// shared short-term backend is unavailable.
    pub async fn get_or_create_temp_secret(
        &self,
        challenge: &str,
        now: OffsetDateTime,
    ) -> Result<Option<TotpSecret>, ApiError> {
        self.short_term
            .get_or_create_temp_secret(challenge, now)
            .await
    }

    // ── Sessions (SQL) ─────────────────────────────────────────────────────

    /// Creates a session and returns its credential token, public id, and CSRF token.
    ///
    /// # Errors
    ///
    /// Returns `internal_error` on RNG failure or `service_unavailable` on
    /// database failure.
    pub async fn create_session(
        &self,
        user_id: &str,
        permissions: Vec<Permission>,
        expires_at: OffsetDateTime,
    ) -> Result<(String, String, String), ApiError> {
        use laravel::db;
        let token = crate::shared::random::random_hex(32)?;
        let public_id = crate::shared::random::random_hex(16)?;
        let csrf_token = crate::shared::random::random_hex(16)?;
        let codes = permission_codes(&permissions).join(",");
        let expires_at = expires_at.unix_timestamp();
        db::query!(
            "INSERT INTO admin_sessions (token, public_id, user_id, permissions, csrf_token, \
             expires_at) VALUES ({token}, {public_id}, {user_id}, {codes}, {csrf_token}, \
             {expires_at})"
        )
        .insert()
        .await
        .map_err(|_| ApiError::new(BusinessCode::ServiceUnavailable))?;
        Ok((token, public_id, csrf_token))
    }

    /// Reads an active session by its credential token.
    ///
    /// # Errors
    ///
    /// Returns `service_unavailable` if the database lookup fails.
    pub async fn session(
        &self,
        token: &str,
        now: OffsetDateTime,
    ) -> Result<Option<SessionRecord>, ApiError> {
        match self.lookup_session(token, now).await? {
            SessionLookup::Active(session) => Ok(Some(session)),
            SessionLookup::Expired | SessionLookup::Missing => Ok(None),
        }
    }

    /// Looks up a session credential. An unknown credential is [`SessionLookup::Missing`];
    /// a database failure surfaces as `service_unavailable` so the caller maps a
    /// degraded session read to `503` instead of a misleading `401`.
    ///
    /// # Errors
    ///
    /// Returns `service_unavailable` when the database is unreachable.
    pub async fn lookup_session(
        &self,
        token: &str,
        now: OffsetDateTime,
    ) -> Result<SessionLookup, ApiError> {
        use laravel::db;
        let row = db::query!(
            "SELECT token, public_id, user_id, permissions, csrf_token, expires_at FROM \
             admin_sessions WHERE token = {token}"
        )
        .select_one()
        .await
        .map_err(|_| ApiError::new(BusinessCode::ServiceUnavailable))?;
        let Some(row) = row else {
            return Ok(SessionLookup::Missing);
        };
        let expires_at: i64 = row
            .try_get::<i64>("expires_at")
            .map_err(|_| ApiError::new(BusinessCode::ServiceUnavailable))?;
        if expires_at <= now.unix_timestamp() {
            // Best-effort cleanup of the expired row; a cleanup failure does not
            // change the fact that the credential is no longer valid.
            let _ = db::query!("DELETE FROM admin_sessions WHERE token = {token}")
                .delete()
                .await;
            return Ok(SessionLookup::Expired);
        }
        Ok(SessionLookup::Active(session_row(&row)?))
    }

    /// Revokes a session by its credential token.
    ///
    /// # Errors
    ///
    /// Returns `service_unavailable` when the deletion cannot be confirmed, so
    /// the caller must not clear the client credential on a failed logout.
    pub async fn revoke_session(&self, token: &str) -> Result<(), ApiError> {
        use laravel::db;
        db::query!("DELETE FROM admin_sessions WHERE token = {token}")
            .delete()
            .await
            .map_err(|_| ApiError::new(BusinessCode::ServiceUnavailable))?;
        Ok(())
    }

    // ── Confirmations (SQL) ────────────────────────────────────────────────
}

/// Records a best-effort challenge-cleanup failure after a committed
/// verification. Only the numeric business code and the caller's request id are
/// emitted; the raw challenge, its Redis key, and any error detail are never
/// logged, so a cleanup failure cannot leak a credential to a subscriber.
fn log_cleanup_failure(error: &ApiError, request_id: &str) {
    tracing::warn!(name: "wearbase.challenge.cleanup.failed",
        error_code = error.business_code(),
        request_id,
        "challenge cleanup after commit failed; single use is still enforced by the database \
         consumption marker"
    );
}
/// Decodes a session row into its record.
fn session_row(row: &laravel::db::AnyRow) -> Result<SessionRecord, ApiError> {
    let token: String = row
        .try_get::<String>("token")
        .map_err(|_| ApiError::new(BusinessCode::ServiceUnavailable))?;
    let public_id: String = row
        .try_get::<String>("public_id")
        .map_err(|_| ApiError::new(BusinessCode::ServiceUnavailable))?;
    let user_id: String = row
        .try_get::<String>("user_id")
        .map_err(|_| ApiError::new(BusinessCode::ServiceUnavailable))?;
    let permissions: String = row
        .try_get::<String>("permissions")
        .map_err(|_| ApiError::new(BusinessCode::ServiceUnavailable))?;
    let csrf_token: String = row
        .try_get::<String>("csrf_token")
        .map_err(|_| ApiError::new(BusinessCode::ServiceUnavailable))?;
    let expires_at: i64 = row
        .try_get::<i64>("expires_at")
        .map_err(|_| ApiError::new(BusinessCode::ServiceUnavailable))?;
    Ok(SessionRecord {
        token,
        public_id,
        user_id,
        permissions: permissions
            .split(',')
            .filter(|code| !code.is_empty())
            .filter_map(Permission::from_code)
            .collect(),
        expires_at: OffsetDateTime::from_unix_timestamp(expires_at)
            .unwrap_or(OffsetDateTime::UNIX_EPOCH),
        csrf_token,
    })
}

/// Maps a permission slice to its code list in display order.
fn permission_codes(permissions: &[Permission]) -> Vec<String> {
    Permission::all()
        .into_iter()
        .filter(|permission| permissions.contains(permission))
        .map(|permission| permission.code().to_owned())
        .collect()
}

#[cfg(test)]
mod tests {
    // Test code may use `expect`/`unwrap` to surface assertion failures and a
    // single shared buffer for the tracing capture.
    #![allow(clippy::expect_used, clippy::unwrap_used, reason = "test assertions")]

    use std::sync::{Arc, Mutex};

    use tracing_subscriber::fmt::MakeWriter;

    use super::*;

    /// A `std::io::Write` sink shared with the test, capturing formatted events.
    #[derive(Clone, Default)]
    struct Shared(Arc<Mutex<Vec<u8>>>);

    impl std::io::Write for Shared {
        fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
            self.0
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .extend_from_slice(buf);
            Ok(buf.len())
        }

        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }

    impl MakeWriter<'_> for Shared {
        type Writer = Shared;

        fn make_writer(&self) -> Self::Writer {
            self.clone()
        }
    }

    #[test]
    fn test_should_log_cleanup_failure_without_credentials() {
        let shared = Shared::default();
        let subscriber = tracing_subscriber::fmt()
            .with_writer(shared.clone())
            .finish();
        let raw_challenge = "a-raw-challenge-token-that-must-not-be-logged";

        tracing::subscriber::with_default(subscriber, || {
            // The cleanup-failure path must never receive the challenge; it only
            // correlates by request id and the numeric business code.
            log_cleanup_failure(&ApiError::new(BusinessCode::ServiceUnavailable), "req-123");
        });

        let output = String::from_utf8(
            shared
                .0
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .clone(),
        )
        .expect("utf-8 capture");
        assert!(
            output.contains("req-123"),
            "must correlate by request id: {output}"
        );
        assert!(
            output.contains("50301"),
            "must record the numeric code: {output}"
        );
        assert!(
            !output.contains(raw_challenge),
            "must never log a challenge: {output}"
        );
        assert!(
            !output.contains("challenge="),
            "must not emit a `challenge` field: {output}"
        );
    }
}

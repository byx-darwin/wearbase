//! Store dispatch and in-memory behavior for sessions.

use super::{
    ApiError, BusinessCode, ChallengePurpose, ChallengeRecord, Check, Confirmation,
    LoginStateRecord, MemoryStore, OffsetDateTime, Permission, ProofRecord, SecretString,
    SessionLookup, SessionRecord, Store, TotpBinding, TotpSecret, TotpVerification,
    admitted_user_id_inner, permissions_inner,
};

impl SessionRecord {
    /// Self-service writes require the same active session, without an admin grant.
    pub(crate) fn self_service_auth(&self) -> super::WriteAuth<'_> {
        super::WriteAuth {
            operator_user_id: &self.user_id,
            session_token: &self.token,
            required: &[],
        }
    }
}

pub(super) fn check_memory_session(
    state: &super::State,
    session: &SessionRecord,
    now: OffsetDateTime,
) -> Result<(), ApiError> {
    if state
        .sessions
        .get(&session.token)
        .is_some_and(|current| current.expires_at > now && current.public_id == session.public_id)
    {
        return Ok(());
    }
    Err(ApiError::new(BusinessCode::Unauthenticated))
}

impl MemoryStore {
    /// Returns the active TOTP binding for a user, if any.
    pub async fn totp_binding(&self, user_id: &str) -> Option<TotpBinding> {
        self.lock().await.totp.get(user_id).cloned()
    }

    /// The provisioned user id for a subject that has been admitted.
    ///
    /// This is the admission gate for login and TOTP verification: it returns
    /// [`None`] for a subject with no provisioned `ACTIVE` user record, which is
    /// exactly the set of subjects never approved (or currently rejected).
    pub async fn admitted_user_id(&self, subject: &str) -> Option<String> {
        let state = self.lock().await;
        admitted_user_id_inner(&state, subject)
    }

    /// Returns or creates the temporary binding secret for a valid, unbound
    /// challenge.
    ///
    /// The get-or-create is performed under a single lock so concurrent
    /// `BeginTotpBinding` calls for the same challenge return the same secret.
    ///
    /// # Errors
    ///
    /// Returns an internal error if the RNG fails.
    pub async fn get_or_create_temp_secret(
        &self,
        challenge: &str,
        now: OffsetDateTime,
    ) -> Result<Option<TotpSecret>, ApiError> {
        let mut state = self.lock().await;
        let Some(challenge) = state.challenges.get_mut(challenge) else {
            return Ok(None);
        };
        if challenge.expires_at <= now || !challenge.binding_required {
            return Ok(None);
        }
        if let Some(secret) = challenge.temp_secret.as_ref() {
            return Ok(Some(secret.clone()));
        }
        let secret = TotpSecret::generate(&challenge.subject)?;
        challenge.temp_secret = Some(secret.clone());
        Ok(Some(secret))
    }

    /// Atomically verifies a TOTP code and commits the first-binding activation,
    /// replay-prevention step, challenge consumption, and a fresh formal session
    /// under one lock.
    ///
    /// The admission re-check, secret selection, time-step comparison, challenge
    /// consumption, binding write, and session creation all happen inside a
    /// single critical section, so two first-binding challenges cannot overwrite
    /// each other, the same time step cannot be replayed across concurrent
    /// verifications, and a failure can never leave a consumed challenge without
    /// its session.
    ///
    /// # Errors
    ///
    /// Returns `challenge_expired`, `application_not_approved`,
    /// `invalid_totp_code`, or `internal_error` (RNG failure).
    pub async fn verify_totp(
        &self,
        challenge: &str,
        code: &str,
        now: OffsetDateTime,
        session_expires_at: OffsetDateTime,
        request_id: &str,
    ) -> Result<TotpVerification, ApiError> {
        let mut state = self.lock().await;
        let challenge_record = state
            .challenges
            .get(challenge)
            .cloned()
            .ok_or_else(|| ApiError::new(BusinessCode::ChallengeExpired))?;
        if challenge_record.expires_at <= now {
            state.challenges.remove(challenge);
            return Err(ApiError::new(BusinessCode::ChallengeExpired));
        }
        if challenge_record.purpose != ChallengePurpose::Login {
            return Err(ApiError::new(BusinessCode::ChallengeExpired));
        }
        let user_id = admitted_user_id_inner(&state, &challenge_record.subject)
            .ok_or_else(|| ApiError::new(BusinessCode::ApplicationNotApproved))?;

        // Verify against the temporary (first binding) or active secret.
        let (step, activate) = if challenge_record.binding_required {
            let secret = challenge_record
                .temp_secret
                .as_ref()
                .ok_or_else(|| ApiError::new(BusinessCode::ChallengeExpired))?;
            let step = Check::Enroll(request_id).verify(secret.secret(), code, now, None)?;
            (step, Some(secret.clone()))
        } else {
            let binding = state
                .totp
                .get(&user_id)
                .ok_or_else(|| ApiError::new(BusinessCode::ChallengeExpired))?;
            (
                binding.fresh_step(code, now, Check::Login(request_id))?,
                None,
            )
        };

        // Re-check first-binding admission: a concurrent first binding may have
        // already activated this user, in which case this challenge must not
        // overwrite it.
        if challenge_record.binding_required && state.totp.contains_key(&user_id) {
            return Err(ApiError::new(BusinessCode::ChallengeExpired));
        }

        if let Some(secret) = activate {
            state.totp.insert(
                user_id.clone(),
                TotpBinding {
                    secret: SecretString::from(secret.secret().to_owned()),
                    last_step: Some(step),
                },
            );
        } else if let Some(binding) = state.totp.get_mut(&user_id) {
            binding.last_step = Some(step);
        }
        state.challenges.remove(challenge);

        // Issue the session within the same critical section so verification and
        // session creation cannot diverge.
        let session_token = crate::shared::random::random_hex(32)?;
        let public_id = crate::shared::random::random_hex(16)?;
        let csrf_token = crate::shared::random::random_hex(16)?;
        let permissions = permissions_inner(&state, &user_id);
        if let Some(user) = state.users.get_mut(&user_id) {
            user.last_login_at = Some(now);
        }
        state.sessions.insert(
            session_token.clone(),
            SessionRecord {
                token: session_token.clone(),
                public_id: public_id.clone(),
                user_id: user_id.clone(),
                permissions: permissions.clone(),
                expires_at: session_expires_at,
                csrf_token: csrf_token.clone(),
            },
        );

        Ok(TotpVerification {
            user_id,
            binding_was_required: challenge_record.binding_required,
            session_token,
            session_id: public_id,
            csrf_token,
            permissions,
            expires_at: session_expires_at,
        })
    }

    /// Creates a login state and returns its token.
    ///
    /// # Errors
    ///
    /// Returns an internal error if the RNG fails.
    pub async fn create_login_state(
        &self,
        purpose: ChallengePurpose,
        browser_nonce: &str,
        expires_at: OffsetDateTime,
    ) -> Result<String, ApiError> {
        let token = crate::shared::random::random_hex(16)?;
        let mut state = self.lock().await;
        state.login_states.insert(
            token.clone(),
            LoginStateRecord {
                purpose,
                browser_nonce: browser_nonce.to_owned(),
                expires_at,
            },
        );
        Ok(token)
    }

    /// Consumes a login state bound to `browser_nonce`, returning its purpose.
    ///
    /// Returns [`None`] when the state is unknown, expired, or the presenting
    /// browser does not match the one that started the login.
    pub async fn consume_login_state(
        &self,
        token: &str,
        browser_nonce: &str,
        now: OffsetDateTime,
    ) -> Option<ChallengePurpose> {
        let mut state = self.lock().await;
        let record = state.login_states.get(token)?;
        if record.expires_at <= now || record.browser_nonce != browser_nonce {
            state.login_states.remove(token);
            return None;
        }
        let purpose = record.purpose;
        state.login_states.remove(token);
        Some(purpose)
    }

    /// Creates an application proof and returns its token.
    ///
    /// # Errors
    ///
    /// Returns an internal error if the RNG fails.
    pub async fn create_proof(
        &self,
        subject: &str,
        expires_at: OffsetDateTime,
    ) -> Result<String, crate::domain::ApiError> {
        let token = crate::shared::random::random_hex(16)?;
        let mut state = self.lock().await;
        state.proofs.insert(
            token.clone(),
            ProofRecord {
                subject: subject.to_owned(),
                expires_at,
                used_for_apply: false,
            },
        );
        Ok(token)
    }

    /// Reads the proof's subject until expiry, including after submission.
    pub async fn lookup_proof(&self, token: &str, now: OffsetDateTime) -> Option<String> {
        ProofRecord::resolve(&mut self.lock().await.proofs, token, now, false)
    }

    /// Claims the proof's single submission, retaining the subject for lookups.
    pub async fn consume_proof(&self, token: &str, now: OffsetDateTime) -> Option<String> {
        ProofRecord::resolve(&mut self.lock().await.proofs, token, now, true)
    }

    /// Creates a login challenge and returns its token.
    ///
    /// # Errors
    ///
    /// Returns an internal error if the RNG fails.
    pub async fn create_challenge(
        &self,
        subject: &str,
        purpose: ChallengePurpose,
        binding_required: bool,
        expires_at: OffsetDateTime,
    ) -> Result<String, crate::domain::ApiError> {
        let token = crate::shared::random::random_hex(16)?;
        let mut state = self.lock().await;
        state.challenges.insert(
            token.clone(),
            ChallengeRecord {
                subject: subject.to_owned(),
                purpose,
                binding_required,
                temp_secret: None,
                expires_at,
            },
        );
        Ok(token)
    }

    /// Creates a session and returns its credential token, public id, and CSRF token.
    ///
    /// # Errors
    ///
    /// Returns an internal error if the RNG fails.
    pub async fn create_session(
        &self,
        user_id: &str,
        permissions: Vec<Permission>,
        expires_at: OffsetDateTime,
    ) -> Result<(String, String, String), crate::domain::ApiError> {
        let token = crate::shared::random::random_hex(32)?;
        let public_id = crate::shared::random::random_hex(16)?;
        let csrf_token = crate::shared::random::random_hex(16)?;
        let mut state = self.lock().await;
        state.sessions.insert(
            token.clone(),
            SessionRecord {
                token: token.clone(),
                public_id: public_id.clone(),
                user_id: user_id.to_owned(),
                permissions,
                expires_at,
                csrf_token: csrf_token.clone(),
            },
        );
        Ok((token, public_id, csrf_token))
    }

    /// Reads an active session by its credential token, checking expiry.
    pub async fn session(&self, token: &str, now: OffsetDateTime) -> Option<SessionRecord> {
        match self.lookup_session(token, now).await {
            SessionLookup::Active(session) => Some(session),
            SessionLookup::Expired | SessionLookup::Missing => None,
        }
    }

    /// Looks up a session credential, distinguishing expired from unknown.
    pub async fn lookup_session(&self, token: &str, now: OffsetDateTime) -> SessionLookup {
        let mut state = self.lock().await;
        let Some(session) = state.sessions.get(token) else {
            return SessionLookup::Missing;
        };
        if session.expires_at <= now {
            state.sessions.remove(token);
            return SessionLookup::Expired;
        }
        SessionLookup::Active(session.clone())
    }

    /// Revokes a session by its credential token.
    pub async fn revoke_session(&self, token: &str) {
        self.lock().await.sessions.remove(token);
    }

    /// Issues a confirmation token bound to the issuing session.
    ///
    /// # Errors
    ///
    /// Returns an internal error if the RNG fails.
    pub async fn issue_confirmation(
        &self,
        session: &str,
        method: &str,
        target: &str,
        change: &str,
        revision: i64,
        expires_at: OffsetDateTime,
    ) -> Result<Confirmation, ApiError> {
        let mut state = self.lock().await;
        state
            .confirmations
            .issue(session, method, target, change, revision, expires_at)
    }
}

#[allow(
    clippy::missing_errors_doc,
    reason = "delegates forward each backend's own documented errors; the enum adds no new error \
              cases"
)]
impl Store {
    /// The provisioned user id for a subject whose application is `APPROVED`.
    pub async fn admitted_user_id(&self, subject: &str) -> Result<Option<String>, ApiError> {
        match self {
            Self::Memory(store) => Ok(store.admitted_user_id(subject).await),
            Self::Sql(store) => store.admitted_user_id(subject).await,
        }
    }

    /// Returns the active TOTP binding for a user, if any.
    pub async fn totp_binding(&self, user_id: &str) -> Result<Option<TotpBinding>, ApiError> {
        match self {
            Self::Memory(store) => Ok(store.totp_binding(user_id).await),
            Self::Sql(store) => store.totp_binding(user_id).await,
        }
    }

    /// Returns or creates the temporary binding secret for a valid challenge.
    pub async fn get_or_create_temp_secret(
        &self,
        challenge: &str,
        now: OffsetDateTime,
    ) -> Result<Option<TotpSecret>, ApiError> {
        match self {
            Self::Memory(store) => store.get_or_create_temp_secret(challenge, now).await,
            Self::Sql(store) => store.get_or_create_temp_secret(challenge, now).await,
        }
    }

    /// Verifies a TOTP code and atomically commits the first-binding activation
    /// and a fresh formal session.
    pub async fn verify_totp(
        &self,
        challenge: &str,
        code: &str,
        now: OffsetDateTime,
        session_expires_at: OffsetDateTime,
        request_id: &str,
    ) -> Result<TotpVerification, ApiError> {
        match self {
            Self::Memory(store) => {
                store
                    .verify_totp(challenge, code, now, session_expires_at, request_id)
                    .await
            }
            Self::Sql(store) => {
                store
                    .verify_totp(challenge, code, now, session_expires_at, request_id)
                    .await
            }
        }
    }

    /// Creates a login state and returns its token.
    pub async fn create_login_state(
        &self,
        purpose: ChallengePurpose,
        browser_nonce: &str,
        expires_at: OffsetDateTime,
    ) -> Result<String, ApiError> {
        match self {
            Self::Memory(store) => {
                store
                    .create_login_state(purpose, browser_nonce, expires_at)
                    .await
            }
            Self::Sql(store) => {
                store
                    .create_login_state(purpose, browser_nonce, expires_at)
                    .await
            }
        }
    }

    /// Consumes a login state bound to `browser_nonce`.
    ///
    /// # Errors
    ///
    /// Returns `service_unavailable` when the shared short-term backend cannot
    /// answer.
    pub async fn consume_login_state(
        &self,
        token: &str,
        browser_nonce: &str,
        now: OffsetDateTime,
    ) -> Result<Option<ChallengePurpose>, ApiError> {
        match self {
            Self::Memory(store) => Ok(store.consume_login_state(token, browser_nonce, now).await),
            Self::Sql(store) => store.consume_login_state(token, browser_nonce, now).await,
        }
    }

    /// Creates an application proof and returns its token.
    pub async fn create_proof(
        &self,
        subject: &str,
        expires_at: OffsetDateTime,
    ) -> Result<String, ApiError> {
        match self {
            Self::Memory(store) => store.create_proof(subject, expires_at).await,
            Self::Sql(store) => store.create_proof(subject, expires_at).await,
        }
    }

    /// Reads the proof's subject until expiry, including after submission.
    ///
    /// # Errors
    /// Returns `service_unavailable` when the shared short-term backend cannot answer.
    pub async fn lookup_proof(
        &self,
        token: &str,
        now: OffsetDateTime,
    ) -> Result<Option<String>, ApiError> {
        match self {
            Self::Memory(store) => Ok(store.lookup_proof(token, now).await),
            Self::Sql(store) => store.lookup_proof(token, now).await,
        }
    }

    /// Claims the proof's single submission, retaining the subject for lookups.
    ///
    /// # Errors
    ///
    /// Returns `service_unavailable` when the shared short-term backend cannot
    /// answer.
    pub async fn consume_proof(
        &self,
        token: &str,
        now: OffsetDateTime,
    ) -> Result<Option<String>, ApiError> {
        match self {
            Self::Memory(store) => Ok(store.consume_proof(token, now).await),
            Self::Sql(store) => store.consume_proof(token, now).await,
        }
    }

    /// Creates a login challenge and returns its token.
    pub async fn create_challenge(
        &self,
        subject: &str,
        purpose: ChallengePurpose,
        binding_required: bool,
        expires_at: OffsetDateTime,
    ) -> Result<String, ApiError> {
        match self {
            Self::Memory(store) => {
                store
                    .create_challenge(subject, purpose, binding_required, expires_at)
                    .await
            }
            Self::Sql(store) => {
                store
                    .create_challenge(subject, purpose, binding_required, expires_at)
                    .await
            }
        }
    }

    /// Creates a session and returns its credential token, public id, and CSRF token.
    pub async fn create_session(
        &self,
        user_id: &str,
        permissions: Vec<Permission>,
        expires_at: OffsetDateTime,
    ) -> Result<(String, String, String), ApiError> {
        match self {
            Self::Memory(store) => store.create_session(user_id, permissions, expires_at).await,
            Self::Sql(store) => store.create_session(user_id, permissions, expires_at).await,
        }
    }

    /// Reads an active session by its credential token.
    pub async fn session(
        &self,
        token: &str,
        now: OffsetDateTime,
    ) -> Result<Option<SessionRecord>, ApiError> {
        match self {
            Self::Memory(store) => Ok(store.session(token, now).await),
            Self::Sql(store) => store.session(token, now).await,
        }
    }

    /// Looks up a session credential, distinguishing expired from unknown.
    pub async fn lookup_session(
        &self,
        token: &str,
        now: OffsetDateTime,
    ) -> Result<SessionLookup, ApiError> {
        match self {
            Self::Memory(store) => Ok(store.lookup_session(token, now).await),
            Self::Sql(store) => store.lookup_session(token, now).await,
        }
    }

    /// Revokes a session by its credential token.
    ///
    /// # Errors
    ///
    /// Returns `service_unavailable` when the SQL backend cannot confirm the
    /// deletion; the caller must not report a successful logout in that case.
    pub async fn revoke_session(&self, token: &str) -> Result<(), ApiError> {
        match self {
            Self::Memory(store) => {
                store.revoke_session(token).await;
                Ok(())
            }
            Self::Sql(store) => store.revoke_session(token).await,
        }
    }

    /// Issues a confirmation token bound to the issuing session.
    pub async fn issue_confirmation(
        &self,
        session: &str,
        method: &str,
        target: &str,
        change: &str,
        revision: i64,
        expires_at: OffsetDateTime,
    ) -> Result<Confirmation, ApiError> {
        match self {
            Self::Memory(store) => {
                store
                    .issue_confirmation(session, method, target, change, revision, expires_at)
                    .await
            }
            Self::Sql(store) => {
                store
                    .issue_confirmation(session, method, target, change, revision, expires_at)
                    .await
            }
        }
    }
}

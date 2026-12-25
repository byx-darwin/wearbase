//! Shared short-term authentication state for the SQL store.
//!
//! Login states and login challenges are single-use and short-lived. Application
//! proofs permit one submission and subject lookups until expiry. The
//! [`Memory`](ShortTermStore::Memory) backend keeps them in
//! process memory for tests and single-instance runs; the
//! [`Redis`](ShortTermStore::Redis) backend stores them under a namespaced key
//! with a TTL so multiple instances sharing one Redis observe the same state.
//! Single-use reads are consumed atomically with a Lua `GET`+`DEL`, and the
//! temporary binding secret is encrypted at rest before it is written.
//!
//! A Redis backend with no reachable connection fails closed (`503`) instead of
//! silently falling back to per-instance state, which would let a callback
//! issued on one instance be replayed on another.

use std::{collections::HashMap, sync::Arc};

use laravel::redis::Commands;
use serde::{Deserialize, Serialize};
use time::OffsetDateTime;
use tokio::sync::Mutex;

use crate::{
    domain::{ApiError, BusinessCode, TotpSecret},
    store::{ChallengePurpose, ChallengeRecord, LoginStateRecord, ProofRecord},
};

/// A shared, cloneable handle to the short-term state.
#[derive(Debug, Clone)]
pub enum ShortTermStore {
    /// In-process backend (tests and single-instance local runs).
    Memory(Arc<Mutex<MemoryState>>),
    /// Redis backend shared across instances. `None` fails closed.
    Redis {
        /// The Redis connection; `None` makes every operation return
        /// `service_unavailable`.
        connection: Option<laravel::redis::Connection>,
        /// Key namespace isolating one environment from another.
        namespace: String,
    },
}

/// In-process short-term state.
///
/// Public only because it appears in the [`ShortTermStore::Memory`] variant;
/// construct it through [`ShortTermStore::memory`].
#[doc(hidden)]
#[derive(Debug, Default)]
pub struct MemoryState {
    challenges: HashMap<String, ChallengeRecord>,
    login_states: HashMap<String, LoginStateRecord>,
    proofs: HashMap<String, ProofRecord>,
}

impl ShortTermStore {
    /// Creates an in-memory backend.
    #[must_use]
    pub fn memory() -> Self {
        Self::Memory(Arc::new(Mutex::new(MemoryState::default())))
    }

    /// Creates a Redis backend. A `None` connection fails closed.
    #[must_use]
    pub fn redis(connection: Option<laravel::redis::Connection>, namespace: String) -> Self {
        Self::Redis {
            connection,
            namespace,
        }
    }

    /// Creates a login state and returns its token.
    ///
    /// # Errors
    ///
    /// Returns `internal_error` on RNG failure or `service_unavailable` when
    /// Redis is unavailable.
    pub async fn create_login_state(
        &self,
        purpose: ChallengePurpose,
        browser_nonce: &str,
        expires_at: OffsetDateTime,
    ) -> Result<String, ApiError> {
        let token = crate::shared::random::random_hex(16)?;
        match self {
            Self::Memory(state) => {
                state.lock().await.login_states.insert(
                    token.clone(),
                    LoginStateRecord {
                        purpose,
                        browser_nonce: browser_nonce.to_owned(),
                        expires_at,
                    },
                );
                Ok(token)
            }
            Self::Redis {
                connection,
                namespace,
            } => {
                let mut connection = require_redis(connection.as_ref())?;
                let value = serde_json::to_string(&LoginStateWire {
                    purpose: purpose_code(purpose).to_owned(),
                    browser_nonce: browser_nonce.to_owned(),
                    expires_at: expires_at.unix_timestamp(),
                })
                .map_err(|_| ApiError::internal())?;
                set_with_ttl(
                    &mut connection,
                    &login_key(namespace, &token),
                    &value,
                    expires_at,
                )
                .await?;
                Ok(token)
            }
        }
    }

    /// Consumes a login state bound to `browser_nonce`, returning its purpose.
    ///
    /// Returns `None` when the state is unknown, expired, or the presenting
    /// browser does not match the one that started the login.
    ///
    /// # Errors
    ///
    /// Returns `service_unavailable` when Redis is unavailable.
    pub async fn consume_login_state(
        &self,
        token: &str,
        browser_nonce: &str,
        now: OffsetDateTime,
    ) -> Result<Option<ChallengePurpose>, ApiError> {
        match self {
            Self::Memory(state) => {
                let mut state = state.lock().await;
                let record = state.login_states.get(token);
                let Some(record) = record else {
                    return Ok(None);
                };
                if record.expires_at <= now || record.browser_nonce != browser_nonce {
                    state.login_states.remove(token);
                    return Ok(None);
                }
                let purpose = record.purpose;
                state.login_states.remove(token);
                Ok(Some(purpose))
            }
            Self::Redis {
                connection,
                namespace,
            } => {
                let mut connection = require_redis(connection.as_ref())?;
                let Some(raw) = consume(&mut connection, &login_key(namespace, token)).await?
                else {
                    return Ok(None);
                };
                let record: LoginStateWire = serde_json::from_str(&raw)
                    .map_err(|_| ApiError::new(BusinessCode::ServiceUnavailable))?;
                if record.expires_at <= now.unix_timestamp()
                    || record.browser_nonce != browser_nonce
                {
                    return Ok(None);
                }
                Ok(purpose_from_code(&record.purpose))
            }
        }
    }

    /// Creates an application proof and returns its token.
    ///
    /// # Errors
    ///
    /// Returns `internal_error` on RNG failure or `service_unavailable` when
    /// Redis is unavailable.
    pub async fn create_proof(
        &self,
        subject: &str,
        expires_at: OffsetDateTime,
    ) -> Result<String, ApiError> {
        let token = crate::shared::random::random_hex(16)?;
        match self {
            Self::Memory(state) => {
                state.lock().await.proofs.insert(
                    token.clone(),
                    ProofRecord {
                        subject: subject.to_owned(),
                        expires_at,
                        used_for_apply: false,
                    },
                );
                Ok(token)
            }
            Self::Redis {
                connection,
                namespace,
            } => {
                let mut connection = require_redis(connection.as_ref())?;
                let value = serde_json::to_string(&ProofWire {
                    subject: subject.to_owned(),
                    expires_at: expires_at.unix_timestamp(),
                    used_for_apply: false,
                })
                .map_err(|_| ApiError::internal())?;
                set_with_ttl(
                    &mut connection,
                    &proof_key(namespace, &token),
                    &value,
                    expires_at,
                )
                .await?;
                Ok(token)
            }
        }
    }

    /// Reads the proof's subject until expiry, including after submission.
    ///
    /// # Errors
    /// Returns `service_unavailable` when Redis is unavailable.
    pub async fn lookup_proof(
        &self,
        token: &str,
        now: OffsetDateTime,
    ) -> Result<Option<String>, ApiError> {
        self.resolve_proof(token, now, false).await
    }

    /// Claims the proof's single submission, retaining the subject for lookups.
    ///
    /// # Errors
    ///
    /// Returns `service_unavailable` when Redis is unavailable.
    pub async fn consume_proof(
        &self,
        token: &str,
        now: OffsetDateTime,
    ) -> Result<Option<String>, ApiError> {
        self.resolve_proof(token, now, true).await
    }

    async fn resolve_proof(
        &self,
        token: &str,
        now: OffsetDateTime,
        claim_submission: bool,
    ) -> Result<Option<String>, ApiError> {
        match self {
            Self::Memory(state) => Ok(ProofRecord::resolve(
                &mut state.lock().await.proofs,
                token,
                now,
                claim_submission,
            )),
            Self::Redis {
                connection,
                namespace,
            } => {
                let mut connection = require_redis(connection.as_ref())?;
                let key = proof_key(namespace, token);
                let raw: Option<String> = if claim_submission {
                    connection
                        .eval(
                            "
                            local value = redis.call('GET', KEYS[1])
                            if not value then return nil end
                            local proof = cjson.decode(value)
                            if proof.used_for_apply or proof.expires_at <= tonumber(ARGV[1]) then
                                return nil
                            end
                            proof.used_for_apply = true
                            redis.call('SET', KEYS[1], cjson.encode(proof), 'KEEPTTL')
                            return value
                            ",
                        )
                        .key(&key)
                        .arg(now.unix_timestamp())
                        .await
                        .map_err(|_| ApiError::new(BusinessCode::ServiceUnavailable))?
                } else {
                    connection
                        .get(&key)
                        .await
                        .map_err(|_| ApiError::new(BusinessCode::ServiceUnavailable))?
                };
                let Some(raw) = raw else {
                    return Ok(None);
                };
                let record: ProofWire = serde_json::from_str(&raw)
                    .map_err(|_| ApiError::new(BusinessCode::ServiceUnavailable))?;
                if record.expires_at <= now.unix_timestamp() {
                    return Ok(None);
                }
                Ok(Some(record.subject))
            }
        }
    }

    /// Creates a login challenge and returns its token.
    ///
    /// # Errors
    ///
    /// Returns `internal_error` on RNG failure or `service_unavailable` when
    /// Redis is unavailable.
    pub async fn create_challenge(
        &self,
        subject: &str,
        purpose: ChallengePurpose,
        binding_required: bool,
        expires_at: OffsetDateTime,
    ) -> Result<String, ApiError> {
        let token = crate::shared::random::random_hex(16)?;
        match self {
            Self::Memory(state) => {
                state.lock().await.challenges.insert(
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
            Self::Redis {
                connection,
                namespace,
            } => {
                let mut connection = require_redis(connection.as_ref())?;
                let value = serde_json::to_string(&ChallengeWire {
                    subject: subject.to_owned(),
                    purpose: purpose_code(purpose).to_owned(),
                    binding_required,
                    expires_at: expires_at.unix_timestamp(),
                })
                .map_err(|_| ApiError::internal())?;
                set_with_ttl(
                    &mut connection,
                    &challenge_key(namespace, &token),
                    &value,
                    expires_at,
                )
                .await?;
                Ok(token)
            }
        }
    }

    /// Reads a valid challenge without consuming it, loading its temporary
    /// binding secret. Returns `None` for an unknown or expired challenge (an
    /// expired challenge is removed).
    ///
    /// # Errors
    ///
    /// Returns `service_unavailable` when Redis is unavailable.
    pub async fn challenge(
        &self,
        token: &str,
        now: OffsetDateTime,
    ) -> Result<Option<ChallengeRecord>, ApiError> {
        match self {
            Self::Memory(state) => {
                let mut state = state.lock().await;
                let Some(record) = state.challenges.get(token).cloned() else {
                    return Ok(None);
                };
                if record.expires_at <= now {
                    state.challenges.remove(token);
                    return Ok(None);
                }
                Ok(Some(record))
            }
            Self::Redis {
                connection,
                namespace,
            } => {
                let mut connection = require_redis(connection.as_ref())?;
                let raw = connection
                    .get(challenge_key(namespace, token))
                    .await
                    .map_err(|_| ApiError::new(BusinessCode::ServiceUnavailable))?;
                let Some(raw) = raw else {
                    return Ok(None);
                };
                let record: ChallengeWire = serde_json::from_str(&raw)
                    .map_err(|_| ApiError::new(BusinessCode::ServiceUnavailable))?;
                if record.expires_at <= now.unix_timestamp() {
                    let _ = connection.del(challenge_key(namespace, token)).await;
                    let _ = connection.del(challenge_secret_key(namespace, token)).await;
                    return Ok(None);
                }
                let temp_secret = self
                    .redis_temp_secret(&mut connection, namespace, token, &record.subject)
                    .await?;
                Ok(Some(ChallengeRecord {
                    subject: record.subject,
                    purpose: purpose_from_code(&record.purpose)
                        .ok_or_else(|| ApiError::new(BusinessCode::ServiceUnavailable))?,
                    binding_required: record.binding_required,
                    temp_secret,
                    expires_at: OffsetDateTime::from_unix_timestamp(record.expires_at)
                        .unwrap_or(OffsetDateTime::UNIX_EPOCH),
                }))
            }
        }
    }

    /// Returns or creates the temporary binding secret for a valid, unbound
    /// challenge. The same challenge returns the same secret; the secret is
    /// encrypted at rest in Redis.
    ///
    /// # Errors
    ///
    /// Returns `internal_error` on RNG failure or `service_unavailable` when
    /// Redis is unavailable.
    pub async fn get_or_create_temp_secret(
        &self,
        token: &str,
        now: OffsetDateTime,
    ) -> Result<Option<TotpSecret>, ApiError> {
        match self {
            Self::Memory(state) => {
                let mut state = state.lock().await;
                let Some(challenge) = state.challenges.get_mut(token) else {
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
            Self::Redis {
                connection,
                namespace,
            } => {
                let mut connection = require_redis(connection.as_ref())?;
                // Validate the challenge before minting a secret.
                let challenge = self
                    .challenge(token, now)
                    .await?
                    .ok_or_else(|| ApiError::new(BusinessCode::ChallengeExpired))?;
                if !challenge.binding_required {
                    return Ok(None);
                }
                let ttl = ttl_seconds(now, challenge.expires_at);
                let secret = TotpSecret::generate(&challenge.subject)?;
                let ciphertext = laravel::crypt::encrypt_string(secret.secret())
                    .map_err(|_| ApiError::new(BusinessCode::ServiceUnavailable))?;
                let stored = get_or_create_secret(
                    &mut connection,
                    &challenge_secret_key(namespace, token),
                    &ciphertext,
                    ttl,
                )
                .await?;
                if stored == ciphertext {
                    Ok(Some(secret))
                } else {
                    let plaintext = laravel::crypt::decrypt_string(&stored)
                        .map_err(|_| ApiError::new(BusinessCode::ServiceUnavailable))?;
                    Ok(Some(TotpSecret::from_base32(plaintext, challenge.subject)))
                }
            }
        }
    }

    /// Removes a challenge and its temporary binding secret.
    ///
    /// # Errors
    ///
    /// Returns `service_unavailable` when Redis is unavailable.
    pub async fn remove_challenge(&self, token: &str) -> Result<(), ApiError> {
        match self {
            Self::Memory(state) => {
                state.lock().await.challenges.remove(token);
                Ok(())
            }
            Self::Redis {
                connection,
                namespace,
            } => {
                let mut connection = require_redis(connection.as_ref())?;
                connection
                    .del(challenge_key(namespace, token))
                    .await
                    .map_err(|_| ApiError::new(BusinessCode::ServiceUnavailable))?;
                let _ = connection.del(challenge_secret_key(namespace, token)).await;
                Ok(())
            }
        }
    }

    /// Reads and decrypts the temporary binding secret for a Redis challenge.
    async fn redis_temp_secret(
        &self,
        connection: &mut laravel::redis::Connection,
        namespace: &str,
        token: &str,
        subject: &str,
    ) -> Result<Option<TotpSecret>, ApiError> {
        let ciphertext = connection
            .get(challenge_secret_key(namespace, token))
            .await
            .map_err(|_| ApiError::new(BusinessCode::ServiceUnavailable))?;
        let Some(ciphertext) = ciphertext else {
            return Ok(None);
        };
        let plaintext = laravel::crypt::decrypt_string(&ciphertext)
            .map_err(|_| ApiError::new(BusinessCode::ServiceUnavailable))?;
        Ok(Some(TotpSecret::from_base32(plaintext, subject.to_owned())))
    }
}

/// A `serde` wire form for a login state.
#[derive(Debug, Serialize, Deserialize)]
struct LoginStateWire {
    purpose: String,
    browser_nonce: String,
    expires_at: i64,
}

/// A `serde` wire form for an application proof.
#[derive(Debug, Serialize, Deserialize)]
struct ProofWire {
    subject: String,
    expires_at: i64,
    #[serde(default)]
    used_for_apply: bool,
}

/// A `serde` wire form for a login challenge. The temporary binding secret is
/// kept in a separate, encrypted key.
#[derive(Debug, Serialize, Deserialize)]
struct ChallengeWire {
    subject: String,
    purpose: String,
    binding_required: bool,
    expires_at: i64,
}

/// Returns a clone of the connection, or a fail-closed `service_unavailable`
/// error. `Connection` is a cheap `Arc` handle, so cloning gives each command a
/// `&mut self` receiver.
fn require_redis(
    connection: Option<&laravel::redis::Connection>,
) -> Result<laravel::redis::Connection, ApiError> {
    connection
        .cloned()
        .ok_or_else(|| ApiError::new(BusinessCode::ServiceUnavailable))
}

/// Whole seconds until `expires_at`, at least one.
fn ttl_seconds(now: OffsetDateTime, expires_at: OffsetDateTime) -> u64 {
    let seconds = expires_at - now;
    u64::try_from(seconds.whole_seconds())
        .unwrap_or(u64::MAX)
        .saturating_add(u64::from(seconds.subsec_nanoseconds() > 0))
        .max(1)
}

/// Sets `value` with a TTL so the key expires at `expires_at`.
async fn set_with_ttl(
    connection: &mut laravel::redis::Connection,
    key: &str,
    value: &str,
    expires_at: OffsetDateTime,
) -> Result<(), ApiError> {
    let now = OffsetDateTime::now_utc();
    let ttl = ttl_seconds(now, expires_at);
    connection
        .set_ex(key, value, ttl)
        .await
        .map_err(|_| ApiError::new(BusinessCode::ServiceUnavailable))
}

/// Atomically reads and deletes `key`, returning the value it held.
async fn consume(
    connection: &mut laravel::redis::Connection,
    key: &str,
) -> Result<Option<String>, ApiError> {
    connection
        .eval(
            "local v = redis.call('GET', KEYS[1]); if v then redis.call('DEL', KEYS[1]) end; \
             return v",
        )
        .key(key)
        .await
        .map_err(|_| ApiError::new(BusinessCode::ServiceUnavailable))
}

/// Atomically returns `key`'s existing value, or stores and returns `value`
/// with a `ttl`-second expiry when the key does not yet exist.
async fn get_or_create_secret(
    connection: &mut laravel::redis::Connection,
    key: &str,
    value: &str,
    ttl: u64,
) -> Result<String, ApiError> {
    connection
        .eval(
            "local existing = redis.call('GET', KEYS[1]); if existing then return existing end; \
             redis.call('SET', KEYS[1], ARGV[1], 'EX', ARGV[2]); return ARGV[1]",
        )
        .key(key)
        .arg(value)
        .arg(ttl)
        .await
        .map_err(|_| ApiError::new(BusinessCode::ServiceUnavailable))
}

fn login_key(namespace: &str, token: &str) -> String {
    format!("{namespace}:login:{token}")
}

fn proof_key(namespace: &str, token: &str) -> String {
    format!("{namespace}:proof:{token}")
}

fn challenge_key(namespace: &str, token: &str) -> String {
    format!("{namespace}:challenge:{token}")
}

fn challenge_secret_key(namespace: &str, token: &str) -> String {
    format!("{namespace}:challenge:{token}:secret")
}

fn purpose_code(purpose: ChallengePurpose) -> &'static str {
    match purpose {
        ChallengePurpose::Apply => "APPLY",
        ChallengePurpose::Login => "LOGIN",
        ChallengePurpose::ReplaceTotp => "REPLACE_TOTP",
    }
}

fn purpose_from_code(code: &str) -> Option<ChallengePurpose> {
    match code {
        "APPLY" => Some(ChallengePurpose::Apply),
        "LOGIN" => Some(ChallengePurpose::Login),
        "REPLACE_TOTP" => Some(ChallengePurpose::ReplaceTotp),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    // Test code may surface assertion failures directly.
    #![allow(clippy::expect_used, clippy::unwrap_used, reason = "test assertions")]

    use time::macros::datetime;

    use super::*;

    #[test]
    fn test_should_round_trip_purpose_codes() {
        assert_eq!(
            purpose_from_code(purpose_code(ChallengePurpose::Apply)),
            Some(ChallengePurpose::Apply)
        );
        assert_eq!(
            purpose_from_code(purpose_code(ChallengePurpose::Login)),
            Some(ChallengePurpose::Login)
        );
        assert_eq!(purpose_from_code("UNKNOWN"), None);
    }

    #[test]
    fn test_should_compute_positive_ttl() {
        let now = datetime!(2030-01-01 00:00:00 UTC);
        assert_eq!(ttl_seconds(now, now + time::Duration::seconds(120)), 120);
        assert_eq!(ttl_seconds(now, now + time::Duration::milliseconds(500)), 1);
    }

    #[tokio::test]
    async fn test_should_consume_login_state_once_in_memory() {
        let store = ShortTermStore::memory();
        let now = datetime!(2030-01-01 00:00:00 UTC);
        let token = store
            .create_login_state(
                ChallengePurpose::Login,
                "nonce",
                now + time::Duration::seconds(300),
            )
            .await
            .expect("create");

        let first = store
            .consume_login_state(&token, "nonce", now)
            .await
            .expect("consume");
        assert_eq!(first, Some(ChallengePurpose::Login));
        let second = store
            .consume_login_state(&token, "nonce", now)
            .await
            .expect("consume");
        assert_eq!(second, None);
    }

    #[tokio::test]
    async fn test_should_get_or_create_same_temp_secret_in_memory() {
        let store = ShortTermStore::memory();
        let now = datetime!(2030-01-01 00:00:00 UTC);
        let token = store
            .create_challenge(
                "uA",
                ChallengePurpose::Login,
                true,
                now + time::Duration::seconds(300),
            )
            .await
            .expect("challenge");

        let first = store
            .get_or_create_temp_secret(&token, now)
            .await
            .expect("secret")
            .expect("some");
        let second = store
            .get_or_create_temp_secret(&token, now)
            .await
            .expect("secret")
            .expect("some");
        assert_eq!(first.secret(), second.secret());
    }

    #[tokio::test]
    async fn test_should_remove_challenge_in_memory() {
        let store = ShortTermStore::memory();
        let now = datetime!(2030-01-01 00:00:00 UTC);
        let token = store
            .create_challenge(
                "uA",
                ChallengePurpose::Login,
                true,
                now + time::Duration::seconds(300),
            )
            .await
            .expect("challenge");
        assert!(store.challenge(&token, now).await.expect("read").is_some());
        store.remove_challenge(&token).await.expect("remove");
        assert!(store.challenge(&token, now).await.expect("read").is_none());
    }

    #[tokio::test]
    async fn test_should_fail_closed_when_redis_is_unavailable() {
        let store = ShortTermStore::redis(None, "wearbase.test".to_owned());
        let now = datetime!(2030-01-01 00:00:00 UTC);
        let err = store
            .create_login_state(
                ChallengePurpose::Login,
                "nonce",
                now + time::Duration::seconds(300),
            )
            .await
            .expect_err("should fail");
        assert_eq!(err.code(), BusinessCode::ServiceUnavailable);
    }
}

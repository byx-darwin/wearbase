//! RFC 6238 time-based one-time passwords (TOTP) using HMAC-SHA1.
//!
//! Secrets are 20 random bytes presented as unpadded base32 (`BASE32_NOPAD`),
//! matching the encoding most authenticator apps expect. Verification accepts
//! the current and neighbouring 30-second time steps to tolerate clock skew,
//! and reports the matched step so callers can reject replay within a window.

use std::fmt;

use data_encoding::{BASE32_NOPAD, HEXLOWER};
use hmac::{Hmac, KeyInit, Mac};
use secrecy::{ExposeSecret, SecretString};
use sha1::Sha1;
use subtle::ConstantTimeEq;
use time::OffsetDateTime;

use crate::domain::{ApiError, BusinessCode};

/// Digest algorithm tag for the `otpauth://` URI.
const ALGORITHM: &str = "SHA1";
/// Number of decimal digits in a TOTP code.
const DIGITS: u32 = 6;
/// Time step length in seconds.
pub(crate) const PERIOD_SECONDS: i64 = 30;
/// Number of neighbouring steps accepted on either side of the current step.
const STEP_TOLERANCE: i64 = 1;

type HmacSha1 = Hmac<Sha1>;

/// A generated TOTP binding secret.
///
/// The base32 form is wrapped in [`SecretString`] so derived `Debug` output is
/// redacted and the secret never appears in logs or URL fragments.
#[derive(Clone)]
pub struct TotpSecret {
    base32: SecretString,
    account: String,
}

impl TotpSecret {
    /// Generates a fresh 160-bit secret for the given account label.
    ///
    /// # Errors
    ///
    /// Returns [`ApiError::internal`] when the operating system RNG fails.
    pub fn generate(account: impl Into<String>) -> Result<Self, ApiError> {
        let mut bytes = [0_u8; 20];
        getrandom::getrandom(&mut bytes).map_err(|_| ApiError::internal())?;
        let base32 = BASE32_NOPAD.encode(&bytes);
        Ok(Self {
            base32: SecretString::from(base32),
            account: account.into(),
        })
    }

    /// Reconstructs a secret from an already-generated base32 value and account
    /// label, used when reading a temporary binding secret back from shared
    /// short-term storage.
    #[must_use]
    pub fn from_base32(base32: impl Into<String>, account: impl Into<String>) -> Self {
        Self {
            base32: SecretString::from(base32.into()),
            account: account.into(),
        }
    }

    /// The unpadded base32 secret for display to the user.
    #[must_use]
    pub fn secret(&self) -> &str {
        self.base32.expose_secret()
    }

    /// The account label used in the provisioning URI.
    #[must_use]
    pub fn account(&self) -> &str {
        &self.account
    }

    /// The `otpauth://` provisioning URI the frontend renders as a QR code.
    #[must_use]
    pub fn otpauth_uri(&self) -> String {
        format!(
            "otpauth://totp/WearBase:{}?secret={}&issuer=WearBase&algorithm={ALGORITHM}&\
             digits={DIGITS}&period={PERIOD_SECONDS}",
            self.account,
            self.secret(),
        )
    }
}

impl fmt::Debug for TotpSecret {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("TotpSecret")
            .field("base32", &"[REDACTED]")
            .field("account", &self.account)
            .finish()
    }
}

/// Result of a TOTP verification.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum VerifyOutcome {
    /// The code matched the given time step.
    Matched {
        /// The matched time step, for replay prevention.
        step: u64,
    },
    /// The code did not match any accepted step.
    Rejected,
}

/// Verifies TOTP codes against a secret.
#[derive(Debug, Clone)]
pub struct TotpVerifier;

impl TotpVerifier {
    /// Returns the six-digit code for the current time step.
    ///
    /// Useful for provisioning flows and for tests that must produce the code
    /// the verifier expects. Returns `None` when `secret` is not valid base32.
    #[must_use]
    pub fn current_code(secret: &str, now: OffsetDateTime) -> Option<String> {
        let key = BASE32_NOPAD.decode(secret.as_bytes()).ok()?;
        let counter = now.unix_timestamp().div_euclid(PERIOD_SECONDS);
        hotp(&key, u64::try_from(counter).unwrap_or_default())
    }

    /// Verifies a six-digit code against `secret` at the given instant.
    ///
    /// Accepts the current step and one step on either side. The code must be
    /// exactly six ASCII digits. Comparison is constant-time.
    #[must_use]
    pub fn verify(secret: &str, code: &str, now: OffsetDateTime) -> VerifyOutcome {
        let Ok(key) = BASE32_NOPAD.decode(secret.as_bytes()) else {
            return VerifyOutcome::Rejected;
        };
        if !is_six_digit_code(code) {
            return VerifyOutcome::Rejected;
        }
        let counter = now.unix_timestamp().div_euclid(PERIOD_SECONDS);

        for step in (counter - STEP_TOLERANCE)..=(counter + STEP_TOLERANCE) {
            if step < 0 {
                continue;
            }
            let Some(expected) = hotp(&key, u64::try_from(step).unwrap_or_default()) else {
                continue;
            };
            if code.as_bytes().ct_eq(expected.as_bytes()).into() {
                return VerifyOutcome::Matched {
                    step: u64::try_from(step).unwrap_or_default(),
                };
            }
        }
        VerifyOutcome::Rejected
    }
}

/// Only login and incident review have a server-issued correlation ID here.
#[derive(Clone, Copy)]
pub(crate) enum Check<'a> {
    Login(&'a str),
    Enroll(&'a str),
    Incident(&'a str),
    StepUp,
    OldDevice,
    NewDevice,
}

impl Check<'_> {
    pub(crate) fn reject(self, now: OffsetDateTime, reason: &'static str) -> ApiError {
        let (operation, id) = match self {
            Self::Login(id) => ("login", id),
            Self::Enroll(id) => ("enroll", id),
            Self::Incident(id) => ("incident_review", id),
            Self::StepUp => ("step_up", ""),
            Self::OldDevice => ("old_device", ""),
            Self::NewDevice => ("new_device", ""),
        };
        let request_id =
            (id.len() == 32 && id.bytes().all(|b| b.is_ascii_hexdigit())).then_some(id);
        let remaining_seconds = PERIOD_SECONDS - now.unix_timestamp().rem_euclid(PERIOD_SECONDS);
        tracing::warn!(name: "totp.rejected", target: "wearbase::totp",
            operation, reason, remaining_seconds, request_id, "TOTP rejected");
        ApiError::new(BusinessCode::InvalidTotpCode)
    }

    pub(crate) fn verify(
        self,
        secret: &str,
        code: &str,
        now: OffsetDateTime,
        last_step: Option<u64>,
    ) -> Result<u64, ApiError> {
        match TotpVerifier::verify(secret, code, now) {
            VerifyOutcome::Matched { step } => match last_step {
                Some(last) if step == last => Err(self.reject(now, "already_used")),
                Some(last) if step < last => Err(self.reject(now, "older_than_last")),
                _ => Ok(step),
            },
            VerifyOutcome::Rejected => Err(self.reject(now, rejected_reason(secret, code, now))),
        }
    }
}

// Only diagnose an already rejected attempt. A match outside the accepted window
// can be a stale code or a clock difference. It must never authorize a request.
fn rejected_reason(secret: &str, code: &str, now: OffsetDateTime) -> &'static str {
    if !is_six_digit_code(code) {
        return "malformed";
    }
    let Ok(key) = BASE32_NOPAD.decode(secret.as_bytes()) else {
        return "invalid_binding";
    };
    let step = now.unix_timestamp().div_euclid(PERIOD_SECONDS);
    let matches = |at| {
        u64::try_from(at)
            .ok()
            .and_then(|n| hotp(&key, n))
            .is_some_and(|expected| bool::from(expected.as_bytes().ct_eq(code.as_bytes())))
    };
    let outside = STEP_TOLERANCE + 1;
    match (matches(step - outside), matches(step + outside)) {
        (true, false) => "past_window",
        (false, true) => "future_window",
        _ => "no_match",
    }
}

/// Whether a string is exactly six ASCII decimal digits.
#[must_use]
fn is_six_digit_code(code: &str) -> bool {
    code.len() == 6 && code.bytes().all(|b| b.is_ascii_digit())
}

/// Computes the HOTP value for `key` and `counter` (RFC 4226, six digits).
///
/// Returns [`None`] if the key cannot be used (never for HMAC-SHA1, whose key
/// length is unrestricted).
#[must_use]
fn hotp(key: &[u8], counter: u64) -> Option<String> {
    let mut mac = HmacSha1::new_from_slice(key).ok()?;
    mac.update(&counter.to_be_bytes());
    let digest = mac.finalize().into_bytes();
    let bytes = digest.as_slice();

    let offset = usize::from(*bytes.get(19)? & 0x0f);
    let window: [u8; 4] = bytes.get(offset..offset + 4)?.try_into().ok()?;
    let value = (u32::from(window[0] & 0x7f) << 24)
        | (u32::from(window[1]) << 16)
        | (u32::from(window[2]) << 8)
        | u32::from(window[3]);
    Some(format!("{:06}", value % 1_000_000))
}

/// Formats a random token as lowercase hex for use as an opaque identifier.
///
/// # Errors
///
/// Returns [`ApiError::internal`] when the operating system RNG fails.
pub(crate) fn random_hex(bytes: usize) -> Result<String, ApiError> {
    let mut buf = vec![0_u8; bytes];
    getrandom::getrandom(&mut buf).map_err(|_| ApiError::internal())?;
    Ok(HEXLOWER.encode(&buf))
}

#[cfg(test)]
mod tests {
    // Test code may use `expect`/`unwrap` to surface assertion failures, and
    // casts from a known-positive `i64` step to `u64` are checked separately.
    #![allow(clippy::expect_used, clippy::unwrap_used, reason = "test assertions")]
    #![allow(clippy::cast_sign_loss, reason = "TOTP steps are non-negative here")]

    use time::OffsetDateTime;

    use super::*;

    /// RFC 4226 Appendix D test vectors, secret "12345678901234567890".
    #[test]
    fn test_should_match_rfc4226_hotp_vectors() {
        let key = b"12345678901234567890";
        let expected = [
            "755224", "287082", "359152", "969429", "338314", "254676", "287922", "162583",
            "399871", "520489",
        ];
        for (counter, want) in expected.into_iter().enumerate() {
            assert_eq!(hotp(key, counter as u64).as_deref(), Some(want));
        }
    }

    #[test]
    fn test_should_reject_malformed_codes() {
        let secret = TotpSecret::generate("uA").expect("rng");
        let now = OffsetDateTime::from_unix_timestamp(1_900_000_000).expect("valid timestamp");
        assert_eq!(
            TotpVerifier::verify(secret.secret(), "12345", now),
            VerifyOutcome::Rejected
        );
        assert_eq!(
            TotpVerifier::verify(secret.secret(), "1234567", now),
            VerifyOutcome::Rejected
        );
        assert_eq!(
            TotpVerifier::verify(secret.secret(), "12a456", now),
            VerifyOutcome::Rejected
        );
    }

    #[test]
    fn test_should_accept_code_across_time_step_tolerance() {
        let secret = TotpSecret::generate("uA").expect("rng");
        let now = OffsetDateTime::from_unix_timestamp(1_900_000_000).expect("valid timestamp");
        let step = now.unix_timestamp().div_euclid(PERIOD_SECONDS);
        let current = hotp(
            &BASE32_NOPAD
                .decode(secret.secret().as_bytes())
                .expect("valid base32"),
            step as u64,
        )
        .expect("valid code");

        // The current step and both neighbours are accepted.
        assert_eq!(
            TotpVerifier::verify(secret.secret(), &current, now),
            VerifyOutcome::Matched { step: step as u64 }
        );
        let next_window = now + time::Duration::seconds(PERIOD_SECONDS);
        assert_eq!(
            TotpVerifier::verify(secret.secret(), &current, next_window),
            VerifyOutcome::Matched { step: step as u64 }
        );
    }

    #[test]
    fn test_should_accept_a_fresh_code_in_every_second_and_reject_reuse() {
        let secret = BASE32_NOPAD.encode(b"12345678901234567890");
        let start = OffsetDateTime::from_unix_timestamp(1_800_000_000).unwrap();
        let code = TotpVerifier::current_code(&secret, start).unwrap();
        let check = Check::Incident("fixture");
        for second in 0..PERIOD_SECONDS {
            let now = start + time::Duration::seconds(second);
            let step = check.verify(&secret, &code, now, None).unwrap();
            let err = check.verify(&secret, &code, now, Some(step)).unwrap_err();
            assert_eq!(err.code(), BusinessCode::InvalidTotpCode);
            assert!(err.data().is_none());
        }
    }

    #[test]
    fn test_should_never_accept_diagnostic_windows_or_disclose_the_reason() {
        let secret = BASE32_NOPAD.encode(b"12345678901234567890");
        let now = OffsetDateTime::from_unix_timestamp(1_800_000_012).unwrap();
        for (offset, reason) in [
            (-3, "no_match"),
            (-2, "past_window"),
            (2, "future_window"),
            (3, "no_match"),
        ] {
            let instant = now + time::Duration::seconds(offset * PERIOD_SECONDS);
            let code = TotpVerifier::current_code(&secret, instant).unwrap();
            assert_eq!(rejected_reason(&secret, &code, now), reason);
            let error = Check::Login("fixture")
                .verify(&secret, &code, now, None)
                .unwrap_err();
            assert_eq!(error.business_code(), 40104);
            assert_eq!(error.msg(), "invalid_totp_code");
            assert!(error.data().is_none());
        }
    }

    #[test]
    fn test_should_generate_provisioning_uri_with_secret() {
        let secret = TotpSecret::generate("uA").expect("rng");
        let uri = secret.otpauth_uri();
        assert!(uri.starts_with("otpauth://totp/WearBase:uA?secret="));
        assert!(uri.contains("issuer=WearBase"));
        assert!(uri.contains("algorithm=SHA1"));
        assert!(uri.contains("digits=6"));
        assert!(uri.contains("period=30"));
    }

    #[test]
    fn test_should_redact_debug_output() {
        let secret = TotpSecret::generate("uA").expect("rng");
        let debug = format!("{secret:?}");
        assert!(debug.contains("[REDACTED]"));
        assert!(!debug.contains(secret.secret()));
    }
}

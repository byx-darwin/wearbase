//! Authentication service: enterprise login, TOTP binding, session lifecycle.

use time::OffsetDateTime;

pub(crate) mod replacement;

use crate::{
    domain::{ApiError, BusinessCode, Permission},
    proto::admin::v1,
    service::AppState,
    store::{ChallengePurpose, SessionLookup},
};

/// A newly issued formal session.
#[derive(Debug, Clone)]
pub struct SessionIssued {
    /// Public session view returned to the client.
    pub view: v1::VerifyTotpResponse,
    /// The opaque credential token carried in the `HttpOnly` cookie.
    pub credential: String,
    /// The CSRF token bound to the session.
    pub csrf_token: String,
}

/// The outcome of starting an enterprise login.
#[derive(Debug, Clone)]
pub struct StartLoginOutcome {
    /// The response view returned to the client.
    pub view: v1::StartLoginResponse,
    /// The browser nonce the login state is bound to; the HTTP layer returns it
    /// as a cookie so the callback can only complete from the same browser.
    pub browser_nonce: String,
}

/// Returns the enabled channel, or a fail-closed `service_unavailable` error.
fn enabled_provider(state: &AppState) -> Result<crate::domain::EnterpriseProvider, ApiError> {
    let Some(provider) = state.config.enterprise else {
        return Err(ApiError::new(BusinessCode::ServiceUnavailable));
    };
    if !state.verifier.supports(provider) {
        return Err(ApiError::new(BusinessCode::ServiceUnavailable));
    }
    Ok(provider)
}

/// Starts an enterprise login and returns the authorize URL with a one-time
/// state bound to the browser and purpose.
///
/// # Errors
///
/// Returns `service_unavailable` when authentication is not configured, and
/// `internal_error` when the RNG fails.
pub async fn start_login(
    state: &AppState,
    purpose: v1::LoginPurpose,
    now: OffsetDateTime,
) -> Result<StartLoginOutcome, ApiError> {
    let challenge_purpose = match purpose {
        v1::LoginPurpose::Apply => ChallengePurpose::Apply,
        v1::LoginPurpose::Login => ChallengePurpose::Login,
        v1::LoginPurpose::Unspecified => {
            return Err(ApiError::invalid_field(vec![crate::domain::FieldError {
                field: "purpose",
                reason: "required",
            }]));
        }
    };
    start_authorization(state, challenge_purpose, None, now).await
}

async fn start_authorization(
    state: &AppState,
    purpose: ChallengePurpose,
    session: Option<&crate::store::SessionRecord>,
    now: OffsetDateTime,
) -> Result<StartLoginOutcome, ApiError> {
    let provider = enabled_provider(state)?;
    let nonce_bytes =
        if provider == crate::domain::EnterpriseProvider::Feishu && !state.config.test_identities {
            32
        } else {
            16
        };
    let browser_nonce = crate::shared::random::random_hex(nonce_bytes)?;
    let nonce_binding = session.map_or_else(
        || browser_nonce.clone(),
        |session| replacement::nonce_binding(&browser_nonce, session),
    );
    let state_token = state
        .store
        .create_login_state(purpose, &nonce_binding, now + state.config.state_ttl)
        .await?;

    let authorize_url = state
        .verifier
        .authorize_url(provider, &state_token, &browser_nonce)
        .ok_or_else(|| ApiError::new(BusinessCode::ServiceUnavailable))?;
    Ok(StartLoginOutcome {
        view: v1::StartLoginResponse {
            authorize_url,
            state: state_token,
            provider: crate::domain::provider_to_proto(provider) as i32,
        },
        browser_nonce,
    })
}

/// Completes an enterprise login callback.
///
/// For the APPLY purpose it returns an application proof; for the LOGIN purpose
/// it returns a login challenge (or `application_not_approved` when the caller
/// is not approved). The callback must present the browser nonce the state was
/// issued to.
///
/// # Errors
///
/// Returns `service_unavailable` when authentication is not configured,
/// `challenge_expired` for an invalid, expired, or cross-browser state,
/// `unauthenticated` for an unverifiable enterprise code, and
/// `application_not_approved` when the LOGIN caller has no approved application.
pub async fn complete_enterprise_login(
    state: &AppState,
    login_state: &str,
    browser_nonce: &str,
    code: &str,
    now: OffsetDateTime,
) -> Result<v1::CompleteEnterpriseLoginResponse, ApiError> {
    enabled_provider(state)?;

    let purpose = state
        .store
        .consume_login_state(login_state, browser_nonce, now)
        .await?
        .ok_or_else(|| ApiError::new(BusinessCode::ChallengeExpired))?;

    let identity = state
        .verifier
        .verify(code, browser_nonce, now)
        .await?
        .ok_or_else(|| ApiError::new(BusinessCode::Unauthenticated))?;

    match purpose {
        ChallengePurpose::ReplaceTotp => Err(ApiError::new(BusinessCode::ChallengeExpired)),
        ChallengePurpose::Apply => {
            let proof = state
                .store
                .create_proof(&identity.subject, now + state.config.proof_ttl)
                .await?;
            Ok(v1::CompleteEnterpriseLoginResponse {
                application_proof: Some(proof),
                display_name: identity.display_name,
                challenge: None,
                totp_binding_required: None,
            })
        }
        ChallengePurpose::Login => {
            let user_id = state.store.admitted_user_id(&identity.subject).await?;
            let Some(user_id) = user_id else {
                return Err(ApiError::new(BusinessCode::ApplicationNotApproved));
            };
            let binding_required = state.store.totp_binding(&user_id).await?.is_none();
            let challenge = state
                .store
                .create_challenge(
                    &identity.subject,
                    ChallengePurpose::Login,
                    binding_required,
                    now + state.config.challenge_ttl,
                )
                .await?;
            Ok(v1::CompleteEnterpriseLoginResponse {
                application_proof: None,
                display_name: identity.display_name,
                challenge: Some(challenge),
                totp_binding_required: Some(binding_required),
            })
        }
    }
}

/// Begins first-time TOTP binding for a valid, unbound challenge.
///
/// # Errors
///
/// Returns `challenge_expired` when the challenge is invalid, expired, or the
/// user is already bound.
pub async fn begin_totp_binding(
    state: &AppState,
    challenge: &str,
    now: OffsetDateTime,
) -> Result<v1::BeginTotpBindingResponse, ApiError> {
    // Get-or-create the temporary secret atomically, so concurrent calls for the
    // same challenge return the same secret.
    let secret = state
        .store
        .get_or_create_temp_secret(challenge, now)
        .await?
        .ok_or_else(|| ApiError::new(BusinessCode::ChallengeExpired))?;
    Ok(v1::BeginTotpBindingResponse {
        secret: secret.secret().to_owned(),
        otpauth_uri: secret.otpauth_uri(),
    })
}

/// Verifies a TOTP code and issues a formal session.
///
/// The verification, first-binding activation, replay-prevention step, challenge
/// consumption, and session issuance are committed atomically in the store. The
/// challenge is consumed exactly once, and no session is issued on failure.
///
/// # Errors
///
/// Returns `challenge_expired` for an invalid or expired challenge,
/// `invalid_totp_code` for a wrong, expired, replayed, or malformed code,
/// `application_not_approved` for a caller without admission, and
/// `service_unavailable` when the store cannot commit.
#[allow(
    clippy::too_many_arguments,
    reason = "the request id accompanies the challenge and code for log correlation"
)]
pub async fn verify_totp(
    state: &AppState,
    challenge: &str,
    code: &str,
    now: OffsetDateTime,
    request_id: &str,
) -> Result<SessionIssued, ApiError> {
    let expires_at = now + state.config.session_ttl;
    let verification = state
        .store
        .verify_totp(challenge, code, now, expires_at, request_id)
        .await?;
    Ok(SessionIssued {
        view: v1::VerifyTotpResponse {
            session_id: verification.session_id,
            user_id: verification.user_id,
            permissions: permission_codes(&verification.permissions),
            expires_at: crate::service::rfc3339(expires_at),
        },
        credential: verification.session_token,
        csrf_token: verification.csrf_token,
    })
}

/// Revokes the current session credential.
///
/// # Errors
///
/// Returns `service_unavailable` when the store cannot confirm the revocation;
/// the caller must not clear the client credential or report success in that
/// case.
pub async fn logout(state: &AppState, session_token: &str) -> Result<(), ApiError> {
    state.store.revoke_session(session_token).await
}

/// Returns the current session view for a valid session credential.
///
/// # Errors
///
/// Returns `session_expired` for an expired credential, `unauthenticated` for an
/// unknown credential, and `service_unavailable` when the live permission set
/// cannot be read.
pub async fn get_session(
    state: &AppState,
    session_token: &str,
    now: OffsetDateTime,
) -> Result<v1::GetSessionResponse, ApiError> {
    let session = match state.store.lookup_session(session_token, now).await? {
        SessionLookup::Active(session) => session,
        SessionLookup::Expired => return Err(ApiError::new(BusinessCode::SessionExpired)),
        SessionLookup::Missing => return Err(ApiError::new(BusinessCode::Unauthenticated)),
    };
    session_view_for(state, &session).await
}

/// Maps a session record to its public view with live permissions.
///
/// # Errors
///
/// Returns `service_unavailable` when the live permission set cannot be read.
pub(crate) async fn session_view_for(
    state: &AppState,
    session: &crate::store::SessionRecord,
) -> Result<v1::GetSessionResponse, ApiError> {
    let permissions = state.store.permissions_for_user(&session.user_id).await?;
    Ok(v1::GetSessionResponse {
        session_id: session.public_id.clone(),
        user_id: session.user_id.clone(),
        permissions: permission_codes(&permissions),
        expires_at: crate::service::rfc3339(session.expires_at),
    })
}

/// Maps permission codes in deterministic display order.
fn permission_codes(permissions: &[Permission]) -> Vec<String> {
    Permission::all()
        .into_iter()
        .filter(|permission| permissions.contains(permission))
        .map(|permission| permission.code().to_owned())
        .collect()
}

//! Test-only SMS challenge delivery with the approved local carrier fixture.

use secrecy::{ExposeSecret, SecretString, zeroize::Zeroize};
use time::Duration;

use super::{authorize, invalid};
use crate::{
    domain::{ApiError, BusinessCode, Permission},
    integrations::{
        IntegrationProfile,
        domestic_sms::{SmsOutcome, SmsSubmission},
    },
    modules::{
        iam::security::write_auth,
        notification::domain::sms_test::{
            SmsFixtureRevision, SmsTestChallenge, digest, expired, valid_id,
        },
    },
    proto::admin::{v1, v1::IntegrationProvider},
    service::{AppState, Principal},
    shared::{
        guards,
        random::{generate_code, random_hex},
    },
};

fn fixture_key(state: &AppState) -> Result<&str, ApiError> {
    state
        .integrations
        .sms_test_key()
        .ok_or_else(|| ApiError::new(BusinessCode::ServiceUnavailable))
}

pub(crate) async fn start(
    state: &AppState,
    principal: &Principal,
    session_token: &str,
    request: &v1::StartSmsSceneTestRequest,
) -> Result<v1::StartSmsSceneTestResponse, ApiError> {
    let required = authorize(principal, Permission::NotificationTest)?;
    let key = fixture_key(state)?;
    if !valid_id(&request.scene_id) {
        return Err(invalid("sceneId", "invalid"));
    }
    let now = state.now();
    let session = guards::resolve_session(state, Some(session_token), now).await?;
    let auth = write_auth(principal, session_token, &required);
    let view = state
        .store
        .list_sms_scenes(&auth, state.clock.as_ref())
        .await?;
    let scene = view
        .items
        .iter()
        .find(|item| item.id.as_ref() == Some(&request.scene_id))
        .ok_or_else(|| ApiError::new(BusinessCode::NotFound))?;
    let template = view
        .templates
        .iter()
        .find(|item| item.template_id == scene.template_id && item.provider == scene.provider)
        .ok_or_else(|| invalid("sceneId", "requires_code_template"))?;
    let cloud_id = template
        .provider_template_id
        .as_deref()
        .ok_or_else(ApiError::internal)?;
    let provider =
        IntegrationProvider::try_from(scene.provider).map_err(|_| ApiError::internal())?;
    let configuration = state
        .store
        .integration_config(provider, &auth, state.clock.as_ref())
        .await?;
    let profile = state
        .integrations
        .require_profile(provider, &configuration.credential_ref)?;
    let target = SecretString::from(
        state
            .integrations
            .domestic_sms_target(profile, &request.target)?,
    );
    let id = random_hex(16)?;
    let code = SecretString::from(generate_code()?);
    let challenge = SmsTestChallenge {
        id: id.clone(),
        scene_id: request.scene_id.clone(),
        target_digest: digest(key, &["sms-scene-target-v1", target.expose_secret()])?,
        session_id: session.public_id,
        code_digest: digest(
            key,
            &[
                "sms-scene-code-v1",
                &request.scene_id,
                &id,
                code.expose_secret(),
            ],
        )?,
        expires_at: (now + Duration::seconds(i64::from(scene.ttl_seconds)))
            .min(session.expires_at)
            .unix_timestamp(),
        resend_at: (now + Duration::seconds(i64::from(scene.resend_seconds))).unix_timestamp(),
        attempts: i32::try_from(scene.max_attempts).map_err(|_| ApiError::internal())?,
        delivered: false,
    };
    let response = challenge.response()?;
    let revisions = SmsFixtureRevision {
        scene: scene.revision.ok_or_else(ApiError::internal)?,
        template: template.revision.ok_or_else(ApiError::internal)?,
        channel: configuration.revision,
    };
    state
        .store
        .reserve_sms_test(challenge, revisions, &auth, state.clock.as_ref())
        .await?;
    send_fixture(state, profile, &target, cloud_id, &id, &code, now).await?;
    state
        .store
        .mark_sms_test_delivered(&id, &auth, state.clock.as_ref())
        .await?;
    Ok(response)
}

async fn send_fixture(
    state: &AppState,
    profile: &IntegrationProfile,
    target: &SecretString,
    cloud_id: &str,
    id: &str,
    code: &SecretString,
    now: time::OffsetDateTime,
) -> Result<(), ApiError> {
    let record_id = format!("scene-{id}");
    let mut variables = [(String::from("code"), code.expose_secret().to_owned())];
    let submission = SmsSubmission {
        target: target.expose_secret(),
        template_id: cloud_id,
        variables: &variables,
        record_id: &record_id,
    };
    let unavailable = |_| ApiError::new(BusinessCode::ServiceUnavailable);
    let send_result = state
        .integrations
        .send_domestic_sms(profile, &submission, now)
        .await;
    let [(_, issued_code)] = &mut variables;
    issued_code.zeroize();
    let message = send_result.map_err(unavailable)?;
    let status = state
        .integrations
        .domestic_sms_receipt(profile, target.expose_secret(), &message, now, state.now())
        .await
        .map_err(unavailable)?;
    if !matches!(status, Some(SmsOutcome::Succeeded)) {
        return Err(ApiError::new(BusinessCode::ServiceUnavailable));
    }
    Ok(())
}

pub(crate) async fn verify(
    state: &AppState,
    principal: &Principal,
    session_token: &str,
    request: &v1::VerifySmsSceneTestRequest,
) -> Result<v1::VerifySmsSceneTestResponse, ApiError> {
    let required = authorize(principal, Permission::NotificationTest)?;
    let key = fixture_key(state)?;
    if !valid_id(&request.challenge_id) || !valid_id(&request.scene_id) {
        return Err(expired());
    }
    if request.code.len() != 6 || !request.code.bytes().all(|byte| byte.is_ascii_digit()) {
        return Err(invalid("code", "invalid"));
    }
    let session = guards::resolve_session(state, Some(session_token), state.now()).await?;
    let auth = write_auth(principal, session_token, &required);
    let candidate = digest(
        key,
        &[
            "sms-scene-code-v1",
            &request.scene_id,
            &request.challenge_id,
            &request.code,
        ],
    )?;
    state
        .store
        .verify_sms_test(
            request,
            &session.public_id,
            &candidate,
            &auth,
            state.clock.as_ref(),
        )
        .await?;
    Ok(v1::VerifySmsSceneTestResponse { verified: true })
}

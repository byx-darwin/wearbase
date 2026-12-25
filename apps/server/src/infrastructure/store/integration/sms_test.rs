//! Shared reservation and challenge verification for the local carrier fixture.

use super::super::{Store, WriteAuth, authorize_inner};
use crate::{
    domain::{ApiError, BusinessCode},
    modules::notification::domain::sms_test::{
        SmsFixtureRevision, SmsTestChallenge, check_cooldown, expired,
    },
    proto::admin::v1::{IntegrationProvider, VerifySmsSceneTestRequest},
    service::Clock,
};

impl Store {
    pub(crate) async fn reserve_sms_test(
        &self,
        challenge: SmsTestChallenge,
        revisions: SmsFixtureRevision,
        auth: &WriteAuth<'_>,
        clock: &dyn Clock,
    ) -> Result<(), ApiError> {
        match self {
            Self::Memory(store) => {
                let mut state = store.lock().await;
                let now = clock.now_utc();
                authorize_inner(&state, auth, now)?;
                let data = &mut state.integrations;
                let scene = data
                    .sms_scenes
                    .iter()
                    .find(|item| item.id.as_deref() == Some(&challenge.scene_id));
                let matched = scene.is_some_and(|scene| {
                    scene.revision == Some(revisions.scene)
                        && data
                            .templates
                            .get(&(scene.provider, scene.template_id.clone()))
                            .and_then(|item| item.revision)
                            == Some(revisions.template)
                        && IntegrationProvider::try_from(scene.provider)
                            .ok()
                            .and_then(|provider| data.configs.get(&provider))
                            .is_some_and(|config| config.revision == revisions.channel)
                });
                if !matched {
                    return Err(ApiError::new(BusinessCode::RevisionConflict));
                }
                let now = now.unix_timestamp();
                data.sms_challenges
                    .retain(|_, record| record.expires_at.max(record.resend_at) > now);
                let key = (challenge.scene_id.clone(), challenge.target_digest.clone());
                if let Some(previous) = data.sms_challenges.get(&key) {
                    check_cooldown(previous.resend_at, now)?;
                }
                data.sms_challenges.insert(key, challenge);
                Ok(())
            }
            Self::Sql(store) => {
                store
                    .reserve_sms_test(challenge, revisions, auth, clock)
                    .await
            }
        }
    }

    pub(crate) async fn mark_sms_test_delivered(
        &self,
        id: &str,
        auth: &WriteAuth<'_>,
        clock: &dyn Clock,
    ) -> Result<(), ApiError> {
        match self {
            Self::Memory(store) => {
                let mut state = store.lock().await;
                authorize_inner(&state, auth, clock.now_utc())?;
                let record = state
                    .integrations
                    .sms_challenges
                    .values_mut()
                    .find(|record| record.id == id)
                    .ok_or_else(expired)?;
                record.delivered = true;
                Ok(())
            }
            Self::Sql(store) => store.mark_sms_test_delivered(id, auth, clock).await,
        }
    }

    pub(crate) async fn verify_sms_test(
        &self,
        request: &VerifySmsSceneTestRequest,
        session_id: &str,
        candidate: &str,
        auth: &WriteAuth<'_>,
        clock: &dyn Clock,
    ) -> Result<(), ApiError> {
        match self {
            Self::Memory(store) => {
                let mut state = store.lock().await;
                let now = clock.now_utc();
                authorize_inner(&state, auth, now)?;
                let record = state
                    .integrations
                    .sms_challenges
                    .values_mut()
                    .find(|record| record.id == request.challenge_id)
                    .ok_or_else(expired)?;
                record.verify(request, session_id, candidate, now.unix_timestamp())
            }
            Self::Sql(store) => {
                store
                    .verify_sms_test(request, session_id, candidate, auth, clock)
                    .await
            }
        }
    }
}

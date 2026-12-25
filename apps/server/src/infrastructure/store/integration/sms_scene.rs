//! Session-authorized in-memory and durable SMS scene metadata.

use super::super::{Store, WriteAuth, authorize_inner};
use crate::{
    domain::ApiError,
    modules::{
        audit::domain::AuditWrite,
        notification::domain::sms_scene::{eligible_template, prepare_scene},
    },
    proto::admin::v1::{ListSmsScenesResponse, SmsScene},
    service::Clock,
};

impl Store {
    pub(crate) async fn list_sms_scenes(
        &self,
        auth: &WriteAuth<'_>,
        clock: &dyn Clock,
    ) -> Result<ListSmsScenesResponse, ApiError> {
        match self {
            Self::Memory(store) => {
                let state = store.lock().await;
                authorize_inner(&state, auth, clock.now_utc())?;
                let mut templates = state
                    .integrations
                    .templates
                    .values()
                    .filter(|template| eligible_template(template))
                    .cloned()
                    .collect::<Vec<_>>();
                templates.sort_by(|left, right| {
                    (left.provider, &left.template_id).cmp(&(right.provider, &right.template_id))
                });
                Ok(ListSmsScenesResponse {
                    items: state.integrations.sms_scenes.clone(),
                    templates,
                    fixture_tests_available: false,
                })
            }
            Self::Sql(store) => store.list_sms_scenes(auth, clock).await,
        }
    }

    pub(crate) async fn save_sms_scene(
        &self,
        expected: i64,
        mut scene: SmsScene,
        auth: &WriteAuth<'_>,
        clock: &dyn Clock,
        audit: Option<&AuditWrite>,
    ) -> Result<SmsScene, ApiError> {
        match self {
            Self::Memory(store) => {
                let mut state = store.lock().await;
                authorize_inner(&state, auth, clock.now_utc())?;
                let template = state
                    .integrations
                    .templates
                    .get(&(scene.provider, scene.template_id.clone()));
                prepare_scene(
                    &mut scene,
                    expected,
                    &state.integrations.sms_scenes,
                    template,
                )?;
                let scenes = &mut state.integrations.sms_scenes;
                if let Some(current) = scenes.iter_mut().find(|item| item.id == scene.id) {
                    current.clone_from(&scene);
                } else {
                    scenes.push(scene.clone());
                }
                scenes.sort_by(|left, right| (&left.name, &left.id).cmp(&(&right.name, &right.id)));
                if let Some(audit) = audit {
                    state.audit.append(audit);
                }
                Ok(scene)
            }
            Self::Sql(store) => {
                store
                    .save_sms_scene(expected, scene, auth, clock, audit)
                    .await
            }
        }
    }
}

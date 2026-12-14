//! Shared in-memory and PostgreSQL entry points for integration data.

mod sms_scene;
mod sms_test;
mod topology;

use std::collections::HashMap;

use super::{SensitiveWrite, Store, WriteAuth, authorize_inner, consume_sensitive_write};
use crate::{
    domain::{
        ApiError, BusinessCode,
        integration::{
            ChannelConfig, IntegrationChange, IntegrationFamily, ResultStatus, TestResult, send,
        },
        step_up::StepUpTarget,
    },
    proto::admin::v1::{IntegrationProvider, IntegrationTemplate, StorageTopology},
    service::Clock,
};

pub(crate) const MAX_TEMPLATES: usize = 100;

#[derive(Debug, Default)]
pub(super) struct IntegrationData {
    pub(super) configs: HashMap<IntegrationProvider, ChannelConfig>,
    templates: HashMap<(i32, String), IntegrationTemplate>,
    results: HashMap<String, TestResult>,
    topology: StorageTopology,
    sms_scenes: Vec<crate::proto::admin::v1::SmsScene>,
    sms_challenges:
        HashMap<(String, String), crate::domain::integration::sms_test::SmsTestChallenge>,
}

pub(crate) fn template_revision(
    current: Option<i64>,
    expected: i64,
    count: usize,
) -> Result<i64, ApiError> {
    if current.is_none() && count >= MAX_TEMPLATES {
        return Err(crate::domain::integration::invalid(
            "template",
            "limit_reached",
        ));
    }
    if current.unwrap_or_default() != expected {
        return Err(ApiError::new(BusinessCode::RevisionConflict));
    }
    expected.checked_add(1).ok_or_else(ApiError::internal)
}

impl Store {
    pub(crate) async fn integration_config(
        &self,
        provider: IntegrationProvider,
        auth: &WriteAuth<'_>,
        clock: &dyn Clock,
    ) -> Result<ChannelConfig, ApiError> {
        match self {
            Self::Memory(store) => {
                let state = store.lock().await;
                authorize_inner(&state, auth, clock.now_utc())?;
                Ok(state
                    .integrations
                    .configs
                    .get(&provider)
                    .cloned()
                    .unwrap_or_default())
            }
            Self::Sql(store) => store.integration_config(provider, auth, clock).await,
        }
    }

    pub(crate) async fn set_integration_config(
        &self,
        change: IntegrationChange<'_>,
        managed_ciphertext: Option<String>,
        auth: &WriteAuth<'_>,
        write: SensitiveWrite<'_>,
    ) -> Result<ChannelConfig, ApiError> {
        match self {
            Self::Memory(store) => {
                let mut state = store.lock().await;
                let now = write.clock.now_utc();
                authorize_inner(&state, auth, now)?;
                let revision = change.next_revision(
                    state
                        .integrations
                        .configs
                        .get(&change.provider)
                        .map_or(0, |config| config.revision),
                )?;
                let audit = write.audit;
                consume_sensitive_write(
                    &mut state,
                    StepUpTarget::IntegrationConfig(change),
                    auth,
                    write,
                    now,
                )?;
                let config = ChannelConfig {
                    credential_ref: change.credential_ref.to_owned(),
                    revision,
                    managed_ciphertext,
                };
                state
                    .integrations
                    .configs
                    .insert(change.provider, config.clone());
                if let Some(audit) = audit {
                    state.audit.append(audit);
                }
                Ok(config)
            }
            Self::Sql(store) => {
                store
                    .set_integration_config(change, managed_ciphertext, auth, write)
                    .await
            }
        }
    }

    pub(crate) async fn notification_templates(
        &self,
        provider: i32,
        auth: &WriteAuth<'_>,
        clock: &dyn Clock,
    ) -> Result<Vec<IntegrationTemplate>, ApiError> {
        match self {
            Self::Memory(store) => {
                let state = store.lock().await;
                authorize_inner(&state, auth, clock.now_utc())?;
                let mut templates: Vec<_> = state
                    .integrations
                    .templates
                    .values()
                    .filter(|item| item.provider == provider)
                    .cloned()
                    .collect();
                templates.sort_by(|a, b| a.template_id.cmp(&b.template_id));
                Ok(templates)
            }
            Self::Sql(store) => store.notification_templates(provider, auth, clock).await,
        }
    }

    pub(crate) async fn save_notification_template(
        &self,
        mut template: IntegrationTemplate,
        expected: i64,
        auth: &WriteAuth<'_>,
        clock: &dyn Clock,
    ) -> Result<IntegrationTemplate, ApiError> {
        match self {
            Self::Memory(store) => {
                let mut state = store.lock().await;
                authorize_inner(&state, auth, clock.now_utc())?;
                let linked = state.integrations.sms_scenes.iter().any(|scene| {
                    scene.provider == template.provider && scene.template_id == template.template_id
                });
                if linked && !crate::domain::integration::sms_scene::eligible_template(&template) {
                    return Err(crate::domain::integration::invalid(
                        "template",
                        "used_by_sms_scene",
                    ));
                }
                let templates = &mut state.integrations.templates;
                let key = (template.provider, template.template_id.clone());
                let current = templates.get(&key).and_then(|item| item.revision);
                let count = templates
                    .values()
                    .filter(|item| item.provider == template.provider)
                    .count();
                template.revision = Some(template_revision(current, expected, count)?);
                templates.insert(key, template.clone());
                Ok(template)
            }
            Self::Sql(store) => {
                store
                    .save_notification_template(template, expected, auth, clock)
                    .await
            }
        }
    }

    pub(crate) async fn start_integration_result(
        &self,
        record: &TestResult,
        revision: i64,
        auth: &WriteAuth<'_>,
        clock: &dyn Clock,
    ) -> Result<Option<TestResult>, ApiError> {
        match self {
            Self::Memory(store) => {
                let mut state = store.lock().await;
                authorize_inner(&state, auth, clock.now_utc())?;
                if state
                    .integrations
                    .configs
                    .get(&record.provider)
                    .is_none_or(|config| config.revision != revision)
                {
                    return Err(ApiError::new(BusinessCode::RevisionConflict));
                }
                if let Some(binding) = &record.send {
                    let cutoff = record.occurred_at.saturating_sub(send::LEGACY_SECONDS);
                    if let Some((existing, prior)) = state
                        .integrations
                        .results
                        .values()
                        .filter_map(|item| Some((item, item.send.as_ref()?)))
                        .filter(|(item, prior)| match &binding.key {
                            Some(key) => prior.key.as_ref() == Some(key),
                            None => item.occurred_at > cutoff && prior.digest == binding.digest,
                        })
                        .max_by_key(|(item, _)| item.occurred_at)
                    {
                        binding.check(prior)?;
                        return Ok(Some(existing.clone()));
                    }
                }
                state
                    .integrations
                    .results
                    .insert(record.id.clone(), record.clone());
                Ok(None)
            }
            Self::Sql(store) => {
                store
                    .start_integration_result(record, revision, auth, clock)
                    .await
            }
        }
    }

    pub(crate) async fn finish_integration_result(
        &self,
        record: &TestResult,
    ) -> Result<(), ApiError> {
        match self {
            Self::Memory(store) => {
                let mut state = store.lock().await;
                if let Some(current) = state.integrations.results.get_mut(&record.id)
                    && current.status == ResultStatus::Pending
                {
                    *current = record.clone();
                }
                Ok(())
            }
            Self::Sql(store) => store.finish_integration_result(record).await,
        }
    }

    pub(crate) async fn integration_result(
        &self,
        family: IntegrationFamily,
        id: &str,
        cutoff: i64,
        auth: &WriteAuth<'_>,
        clock: &dyn Clock,
    ) -> Result<TestResult, ApiError> {
        match self {
            Self::Memory(store) => {
                let state = store.lock().await;
                authorize_inner(&state, auth, clock.now_utc())?;
                state
                    .integrations
                    .results
                    .get(id)
                    .filter(|record| {
                        record.provider.family() == Some(family) && record.occurred_at >= cutoff
                    })
                    .cloned()
                    .ok_or_else(|| ApiError::new(BusinessCode::NotFound))
            }
            Self::Sql(store) => {
                store
                    .integration_result(family, id, cutoff, auth, clock)
                    .await
            }
        }
    }

    pub(crate) async fn apply_integration_event(
        &self,
        provider: IntegrationProvider,
        credential_ref: &str,
        record_id: Option<&str>,
        message_id: &str,
        status: ResultStatus,
        reason: Option<&str>,
    ) -> Result<bool, ApiError> {
        match self {
            Self::Memory(store) => {
                let mut state = store.lock().await;
                let record = state.integrations.results.values_mut().find(|record| {
                    record.provider == provider
                        && record.credential_ref == credential_ref
                        && match record_id {
                            Some(id) => {
                                record.id == id
                                    && record
                                        .message_id
                                        .as_deref()
                                        .is_none_or(|stored| stored == message_id)
                            }
                            None => record.message_id.as_deref() == Some(message_id),
                        }
                });
                let Some(record) = record else {
                    return Ok(false);
                };
                if record.status == ResultStatus::Pending {
                    record.status = status;
                    record.reason = reason.map(str::to_owned);
                    record.message_id = Some(message_id.to_owned());
                }
                Ok(true)
            }
            Self::Sql(store) => {
                store
                    .apply_integration_event(
                        provider,
                        credential_ref,
                        record_id,
                        message_id,
                        status,
                        reason,
                    )
                    .await
            }
        }
    }
}

//! Validation and optimistic revision rules for domestic verification SMS scenes.

use super::{IntegrationFamily, invalid, is_identifier};
use crate::{
    domain::{ApiError, BusinessCode},
    proto::admin::v1::{IntegrationProvider, IntegrationTemplate, SaveSmsSceneRequest, SmsScene},
    shared::random::random_hex,
};

const MAX_SCENES: usize = 100;

pub(crate) fn eligible_template(template: &IntegrationTemplate) -> bool {
    IntegrationProvider::try_from(template.provider).is_ok_and(IntegrationProvider::is_domestic_sms)
        && template.variables == ["code"]
        && template
            .text
            .as_deref()
            .is_some_and(|text| text.contains("{{code}}"))
}

pub(crate) fn read_change(request: &SaveSmsSceneRequest) -> Result<(i64, SmsScene), ApiError> {
    let revision = request
        .expected_revision
        .filter(|value| *value >= 0)
        .ok_or_else(|| invalid("expectedRevision", "invalid"))?;
    let mut scene = request
        .scene
        .clone()
        .ok_or_else(|| invalid("scene", "required"))?;
    if scene.id.as_ref().is_some_and(|value| {
        value.len() != 32
            || !value
                .bytes()
                .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
    }) {
        return Err(invalid("scene.id", "invalid"));
    }
    if scene.name.trim().is_empty()
        || scene.name.trim().len() > 128
        || scene.name.chars().any(char::is_control)
    {
        return Err(invalid("scene.name", "invalid"));
    }
    scene.name = scene.name.trim().to_owned();
    if !IntegrationFamily::Notification
        .provider(scene.provider)?
        .is_domestic_sms()
    {
        return Err(invalid("scene.provider", "invalid"));
    }
    if !is_identifier(&scene.template_id, 64) {
        return Err(invalid("scene.templateId", "invalid"));
    }
    if !(30..=1800).contains(&scene.ttl_seconds) {
        return Err(invalid("scene.ttlSeconds", "invalid"));
    }
    if !(1..=scene.ttl_seconds).contains(&scene.resend_seconds) {
        return Err(invalid("scene.resendSeconds", "invalid"));
    }
    if !(1..=10).contains(&scene.max_attempts) {
        return Err(invalid("scene.maxAttempts", "invalid"));
    }
    Ok((revision, scene))
}

pub(crate) fn prepare_scene(
    scene: &mut SmsScene,
    expected: i64,
    items: &[SmsScene],
    template: Option<&IntegrationTemplate>,
) -> Result<(), ApiError> {
    let current = if let Some(id) = &scene.id {
        Some(
            items
                .iter()
                .find(|item| item.id.as_ref() == Some(id))
                .ok_or_else(|| ApiError::new(BusinessCode::NotFound))?,
        )
    } else {
        if items.len() >= MAX_SCENES {
            return Err(invalid("scene", "limit_reached"));
        }
        None
    };
    if current.and_then(|item| item.revision).unwrap_or_default() != expected {
        return Err(ApiError::new(BusinessCode::RevisionConflict));
    }
    if items
        .iter()
        .any(|item| item.id != scene.id && item.name == scene.name)
    {
        return Err(invalid("scene.name", "duplicate"));
    }
    if !template.is_some_and(eligible_template) {
        return Err(invalid("scene.templateId", "requires_code_template"));
    }
    if scene.id.is_none() {
        scene.id = Some(random_hex(16)?);
    }
    scene.revision = Some(expected.checked_add(1).ok_or_else(ApiError::internal)?);
    Ok(())
}

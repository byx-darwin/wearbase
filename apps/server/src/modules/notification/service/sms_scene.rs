//! Protected recording and listing of domestic SMS scene policy.

use time::OffsetDateTime;

use super::{authorize, template_access};
use crate::{
    domain::{ApiError, Permission},
    modules::{
        audit::{domain::AuditWrite, service::AuditedInput},
        iam::security::write_auth,
        notification::domain::sms_scene::read_change,
    },
    proto::admin::v1::{
        ListSmsScenesRequest, ListSmsScenesResponse, SaveSmsSceneRequest, SmsScene,
    },
    service::{AppState, Principal},
};

impl AuditedInput for SaveSmsSceneRequest {
    fn submitted_confirmation(&self) -> bool {
        false
    }
}

pub(crate) async fn list(
    state: &AppState,
    principal: &Principal,
    session: &str,
    _request: &ListSmsScenesRequest,
) -> Result<ListSmsScenesResponse, ApiError> {
    let required = template_access(principal)?;
    let auth = write_auth(principal, session, &required);
    let mut response = state
        .store
        .list_sms_scenes(&auth, state.clock.as_ref())
        .await?;
    response.fixture_tests_available =
        principal.can(Permission::NotificationTest) && state.integrations.sms_test_key().is_some();
    Ok(response)
}

pub(crate) async fn save(
    state: &AppState,
    principal: &Principal,
    session: &str,
    request: &SaveSmsSceneRequest,
    _now: OffsetDateTime,
    audit: Option<&AuditWrite>,
) -> Result<SmsScene, ApiError> {
    let required = authorize(principal, Permission::NotificationTemplate)?;
    let auth = write_auth(principal, session, &required);
    let (expected, scene) = read_change(request)?;
    state
        .store
        .save_sms_scene(expected, scene, &auth, state.clock.as_ref(), audit)
        .await
}

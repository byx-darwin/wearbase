//! Transactional persistence of domestic SMS configuration.

use laravel::{db, db::AnyRow};

use super::{SqlStore, recover_api_error, unavailable};
use crate::{
    domain::{
        ApiError,
        audit::AuditWrite,
        integration::{
            invalid,
            sms_scene::{eligible_template, prepare_scene},
        },
    },
    proto::admin::v1::{IntegrationProvider, IntegrationTemplate, ListSmsScenesResponse, SmsScene},
    service::Clock,
    store::WriteAuth,
};

fn scene_row(row: &AnyRow) -> Result<SmsScene, ApiError> {
    let positive = |column| {
        let value: i32 = row.try_get(column).map_err(unavailable)?;
        u32::try_from(value).map_err(unavailable)
    };
    Ok(SmsScene {
        id: Some(row.try_get("id").map_err(unavailable)?),
        name: row.try_get("name").map_err(unavailable)?,
        provider: row.try_get("provider").map_err(unavailable)?,
        template_id: row.try_get("template_id").map_err(unavailable)?,
        ttl_seconds: positive("ttl_seconds")?,
        resend_seconds: positive("resend_seconds")?,
        max_attempts: positive("max_attempts")?,
        revision: Some(row.try_get("revision").map_err(unavailable)?),
    })
}

async fn scenes() -> Result<Vec<SmsScene>, ApiError> {
    db::query!(
        "SELECT id, name, provider, template_id, ttl_seconds, resend_seconds,
                max_attempts, revision FROM admin_sms_scenes ORDER BY name, id"
    )
    .use_write_connection()
    .select()
    .await
    .map_err(unavailable)?
    .iter()
    .map(scene_row)
    .collect()
}

pub(super) async fn ensure_template_can_change(
    template: &IntegrationTemplate,
) -> Result<(), ApiError> {
    if eligible_template(template) {
        return Ok(());
    }
    let linked = db::query!(
        "SELECT EXISTS(SELECT 1 FROM admin_sms_scenes
        WHERE provider = {template.provider} AND template_id = {template.template_id})"
    )
    .use_write_connection()
    .scalar::<bool>()
    .await
    .map_err(unavailable)?
    .unwrap_or(false);
    if linked {
        return Err(invalid("template", "used_by_sms_scene"));
    }
    Ok(())
}

impl SqlStore {
    pub(crate) async fn list_sms_scenes(
        &self,
        auth: &WriteAuth<'_>,
        clock: &dyn Clock,
    ) -> Result<ListSmsScenesResponse, ApiError> {
        db::transaction(async |_tx| {
            self.lock_sensitive_write().await?;
            self.authorize_locked(auth, clock.now_utc()).await?;
            let aliyun = i32::from(IntegrationProvider::AliyunSms);
            let tencent = i32::from(IntegrationProvider::TencentSms);
            let templates = db::query!(
                "SELECT template::text AS payload FROM admin_notification_templates
                WHERE provider IN ({aliyun}, {tencent}) ORDER BY provider, template_id"
            )
            .use_write_connection()
            .select_as::<String>()
            .await
            .map_err(unavailable)?;
            let templates = templates
                .iter()
                .map(|payload| serde_json::from_str(payload).map_err(unavailable))
                .collect::<Result<Vec<_>, _>>()?
                .into_iter()
                .filter(eligible_template)
                .collect();
            Ok(ListSmsScenesResponse {
                items: scenes().await?,
                templates,
                fixture_tests_available: false,
            })
        })
        .await
        .map_err(|error| recover_api_error(&error))
    }

    pub(crate) async fn save_sms_scene(
        &self,
        expected: i64,
        mut scene: SmsScene,
        auth: &WriteAuth<'_>,
        clock: &dyn Clock,
        audit: Option<&AuditWrite>,
    ) -> Result<SmsScene, ApiError> {
        db::transaction(async |_tx| {
            self.lock_sensitive_write().await?;
            self.authorize_locked(auth, clock.now_utc()).await?;
            let payload = db::query!(
                "SELECT template::text AS payload FROM admin_notification_templates
                WHERE provider = {scene.provider} AND template_id = {scene.template_id}"
            )
            .use_write_connection()
            .scalar::<String>()
            .await
            .map_err(unavailable)?;
            let template = payload
                .as_deref()
                .map(|value| serde_json::from_str(value).map_err(unavailable))
                .transpose()?;
            prepare_scene(&mut scene, expected, &scenes().await?, template.as_ref())?;
            let id = scene.id.as_deref().ok_or_else(ApiError::internal)?;
            let revision = scene.revision.ok_or_else(ApiError::internal)?;
            let ttl = i32::try_from(scene.ttl_seconds).map_err(unavailable)?;
            let resend = i32::try_from(scene.resend_seconds).map_err(unavailable)?;
            let attempts = i32::try_from(scene.max_attempts).map_err(unavailable)?;
            db::query!(
                "INSERT INTO admin_sms_scenes (id, name, provider, template_id, ttl_seconds,
                resend_seconds, max_attempts, revision) VALUES
                ({id}, {scene.name}, {scene.provider}, {scene.template_id}, {ttl}, {resend}, \
                 {attempts}, {revision})
                ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, provider = EXCLUDED.provider,
                template_id = EXCLUDED.template_id, ttl_seconds = EXCLUDED.ttl_seconds,
                resend_seconds = EXCLUDED.resend_seconds, max_attempts = EXCLUDED.max_attempts,
                revision = EXCLUDED.revision"
            )
            .insert()
            .await
            .map_err(unavailable)?;
            if let Some(audit) = audit {
                self.append_audit(&audit.event).await?;
            }
            Ok(scene)
        })
        .await
        .map_err(|error| recover_api_error(&error))
    }
}

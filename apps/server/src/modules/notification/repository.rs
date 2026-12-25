//! Notification templates and their scenario constraints.

mod sms_scene;
mod sms_test;

use laravel::db::{self};

use crate::{
    domain::ApiError,
    proto::admin::v1::IntegrationTemplate,
    service::Clock,
    sql_store::{SqlStore, recover_api_error, unavailable},
    store::{WriteAuth, integration::template_revision},
};

impl SqlStore {
    pub(crate) async fn notification_templates(
        &self,
        provider: i32,
        auth: &WriteAuth<'_>,
        clock: &dyn Clock,
    ) -> Result<Vec<IntegrationTemplate>, ApiError> {
        db::transaction(async |_tx| {
            self.lock_sensitive_write().await?;
            self.authorize_locked(auth, clock.now_utc()).await?;
            let rows = db::query!(
                "SELECT template::text AS payload FROM admin_notification_templates
                WHERE provider = {provider} ORDER BY template_id"
            )
            .use_write_connection()
            .select()
            .await
            .map_err(unavailable)?;
            let templates: Result<_, _> = rows
                .iter()
                .map(|row| {
                    let payload: String = row.try_get("payload").map_err(unavailable)?;
                    serde_json::from_str(&payload).map_err(unavailable)
                })
                .collect();
            Ok(templates?)
        })
        .await
        .map_err(|err| recover_api_error(&err))
    }

    pub(crate) async fn save_notification_template(
        &self,
        mut template: IntegrationTemplate,
        expected: i64,
        auth: &WriteAuth<'_>,
        clock: &dyn Clock,
    ) -> Result<IntegrationTemplate, ApiError> {
        db::transaction(async |_tx| {
            self.lock_sensitive_write().await?;
            self.authorize_locked(auth, clock.now_utc()).await?;
            sms_scene::ensure_template_can_change(&template).await?;
            let provider = template.provider;
            let template_id = template.template_id.as_str();
            let row = db::query!(
                "SELECT count(*) AS total, max(revision) FILTER (WHERE template_id = \
                 {template_id}) AS current
                FROM admin_notification_templates WHERE provider = {provider}"
            )
            .use_write_connection()
            .select_one()
            .await
            .map_err(unavailable)?
            .ok_or_else(|| unavailable(()))?;
            let total: i64 = row.try_get("total").map_err(unavailable)?;
            let current: Option<i64> = row.try_get("current").map_err(unavailable)?;
            let revision = template_revision(
                current,
                expected,
                usize::try_from(total).map_err(unavailable)?,
            )?;
            template.revision = Some(revision);
            let payload = serde_json::to_string(&template).map_err(unavailable)?;
            db::query!(
                "INSERT INTO admin_notification_templates (provider, template_id, revision, \
                 template)
                VALUES ({provider}, {template_id}, {revision}, CAST({payload} AS jsonb)) ON \
                 CONFLICT (provider, template_id)
                DO UPDATE SET revision = EXCLUDED.revision, template = EXCLUDED.template"
            )
            .insert()
            .await
            .map_err(unavailable)?;
            Ok(template)
        })
        .await
        .map_err(|err| recover_api_error(&err))
    }
}

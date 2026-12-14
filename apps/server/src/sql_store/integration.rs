//! PostgreSQL queries for isolated test providers.

mod sms_scene;
mod sms_test;
mod topology;

use laravel::db::{self, AnyRow};

use super::{SqlStore, recover_api_error};
use crate::{
    domain::{
        ApiError, BusinessCode,
        integration::{
            ChannelConfig, IntegrationChange, IntegrationFamily, ResultStatus, TestResult, send,
        },
        step_up::StepUpTarget,
    },
    proto::admin::v1::{IntegrationProvider, IntegrationTemplate},
    service::Clock,
    store::{SensitiveWrite, WriteAuth, integration::template_revision},
};

fn unavailable<T>(_: T) -> ApiError {
    ApiError::new(BusinessCode::ServiceUnavailable)
}

impl SqlStore {
    pub(super) async fn select_integration_config(
        provider: IntegrationProvider,
    ) -> Result<ChannelConfig, ApiError> {
        let provider = i32::from(provider);
        let row = db::query!(
            "SELECT credential_ref, revision,
             COALESCE(managed_storage_ciphertext, managed_smtp_ciphertext) AS managed_ciphertext \
             FROM admin_integration_configs WHERE provider = {provider}"
        )
        .use_write_connection()
        .select_one()
        .await
        .map_err(unavailable)?;
        row.map_or_else(
            || Ok(ChannelConfig::default()),
            |row| {
                Ok(ChannelConfig {
                    credential_ref: row.try_get("credential_ref").map_err(unavailable)?,
                    revision: row.try_get("revision").map_err(unavailable)?,
                    managed_ciphertext: row.try_get("managed_ciphertext").map_err(unavailable)?,
                })
            },
        )
    }

    pub(crate) async fn integration_config(
        &self,
        provider: IntegrationProvider,
        auth: &WriteAuth<'_>,
        clock: &dyn Clock,
    ) -> Result<ChannelConfig, ApiError> {
        db::transaction(async |_tx| {
            self.lock_sensitive_write().await?;
            self.authorize_locked(auth, clock.now_utc()).await?;
            Ok(Self::select_integration_config(provider).await?)
        })
        .await
        .map_err(|err| recover_api_error(&err))
    }

    pub(crate) async fn set_integration_config(
        &self,
        change: IntegrationChange<'_>,
        managed_ciphertext: Option<String>,
        auth: &WriteAuth<'_>,
        write: SensitiveWrite<'_>,
    ) -> Result<ChannelConfig, ApiError> {
        db::transaction(async |_tx| {
            self.lock_sensitive_write().await?;
            self.authorize_locked(auth, write.clock.now_utc()).await?;
            let config = Self::select_integration_config(change.provider).await?;
            let revision = change.next_revision(config.revision)?;
            let audit = write.audit;
            self.consume_sensitive_write(StepUpTarget::IntegrationConfig(change), auth, write)
                .await?;
            let provider = i32::from(change.provider);
            let (storage, smtp) = if change.provider == IntegrationProvider::Smtp {
                (None, managed_ciphertext.as_deref())
            } else {
                (managed_ciphertext.as_deref(), None)
            };
            db::query!(
                "INSERT INTO admin_integration_configs
                    (provider, credential_ref, revision, managed_storage_ciphertext, \
                 managed_smtp_ciphertext)
                VALUES ({provider}, {change.credential_ref}, {revision}, {storage}, {smtp})
                ON CONFLICT (provider) DO UPDATE SET credential_ref = EXCLUDED.credential_ref,
                    revision = EXCLUDED.revision,
                    managed_storage_ciphertext = EXCLUDED.managed_storage_ciphertext,
                    managed_smtp_ciphertext = EXCLUDED.managed_smtp_ciphertext"
            )
            .insert()
            .await
            .map_err(unavailable)?;
            if let Some(audit) = audit {
                self.append_audit(&audit.event).await?;
            }
            Ok(ChannelConfig {
                credential_ref: change.credential_ref.to_owned(),
                revision,
                managed_ciphertext,
            })
        })
        .await
        .map_err(|err| recover_api_error(&err))
    }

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

    pub(crate) async fn start_integration_result(
        &self,
        record: &TestResult,
        revision: i64,
        auth: &WriteAuth<'_>,
        clock: &dyn Clock,
    ) -> Result<Option<TestResult>, ApiError> {
        db::transaction(async |_tx| {
            self.lock_sensitive_write().await?;
            self.authorize_locked(auth, clock.now_utc()).await?;
            let config = Self::select_integration_config(record.provider).await?;
            if config.revision != revision || config.credential_ref != record.credential_ref {
                return Err(ApiError::new(BusinessCode::RevisionConflict).into());
            }
            // The transaction lock serializes the legacy window with insertion.
            // An existing PENDING record is also a reservation: never redeliver it.
            if let Some(binding) = &record.send
                && let Some(existing) = Self::previous_send(binding, record.occurred_at).await?
            {
                return Ok(Some(existing));
            }
            let send_key = record.send.as_ref().and_then(|b| b.key.as_deref());
            let send_digest = record.send.as_ref().map(|b| b.digest.as_str());
            let family = record
                .provider
                .family()
                .ok_or_else(ApiError::internal)?
                .code();
            let provider = i32::from(record.provider);
            let status = record.status.code();
            let sms_target = record.sms_target_ciphertext.as_deref();
            db::query!(
                "INSERT INTO admin_integration_results
              (id, provider, family, operation, status, target, occurred_at, credential_ref, \
                 sms_target_ciphertext, send_key, send_digest)
              VALUES ({record.id}, {provider}, {family}, {record.operation}, {status}, \
                 {record.target}, {record.occurred_at}, {record.credential_ref}, {sms_target}, \
                 {send_key}, {send_digest})"
            )
            .insert()
            .await
            .map_err(unavailable)?;
            Ok(None)
        })
        .await
        .map_err(|err| recover_api_error(&err))
    }

    async fn previous_send(
        binding: &send::Binding,
        now: i64,
    ) -> Result<Option<TestResult>, ApiError> {
        let cutoff = now.saturating_sub(send::LEGACY_SECONDS);
        let key = binding.key.as_deref();
        let row = db::query!(
            "SELECT id, provider, operation, status, target, reason, occurred_at,
                    credential_ref, message_id, sms_target_ciphertext, send_key, send_digest
             FROM admin_integration_results
             WHERE send_key = {key} OR
                ({key}::text IS NULL AND send_digest = {binding.digest} AND occurred_at > {cutoff})
             ORDER BY occurred_at DESC, id DESC LIMIT 1"
        )
        .use_write_connection()
        .select_one()
        .await
        .map_err(unavailable)?;
        let Some(row) = row else {
            return Ok(None);
        };
        let existing = result_row(&row)?;
        binding.check(existing.send.as_ref().ok_or_else(ApiError::internal)?)?;
        Ok(Some(existing))
    }

    pub(crate) async fn finish_integration_result(
        &self,
        record: &TestResult,
    ) -> Result<(), ApiError> {
        let status = record.status.code();
        let sms_target = record.sms_target_ciphertext.as_deref();
        db::query!(
            "UPDATE admin_integration_results SET status = {status}, reason = {record.reason}, \
             message_id = {record.message_id}, sms_target_ciphertext = {sms_target}
            WHERE id = {record.id} AND status = 'PENDING'"
        )
        .update()
        .await
        .map_err(unavailable)?;
        Ok(())
    }

    pub(crate) async fn integration_result(
        &self,
        family: IntegrationFamily,
        id: &str,
        cutoff: i64,
        auth: &WriteAuth<'_>,
        clock: &dyn Clock,
    ) -> Result<TestResult, ApiError> {
        db::transaction(async |_tx| {
            self.lock_sensitive_write().await?;
            self.authorize_locked(auth, clock.now_utc()).await?;
            let family = family.code();
            let row = db::query!(
                "SELECT id, provider, operation, status, target, reason, occurred_at, \
                 credential_ref, message_id, sms_target_ciphertext, send_key, send_digest
                FROM admin_integration_results WHERE id = {id} AND family = {family} AND \
                 occurred_at >= {cutoff}"
            )
            .use_write_connection()
            .select_one()
            .await
            .map_err(unavailable)?
            .ok_or_else(|| ApiError::new(BusinessCode::NotFound))?;
            Ok(result_row(&row)?)
        })
        .await
        .map_err(|err| recover_api_error(&err))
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
        let provider = i32::from(provider);
        let status = status.code();
        let updated = db::query!(
            "UPDATE admin_integration_results SET status = {status}, reason = {reason}, \
             message_id = {message_id}
            WHERE provider = {provider} AND credential_ref = {credential_ref} AND status = \
             'PENDING'
              AND (({record_id}::text IS NULL AND message_id = {message_id}) OR
                   (id = {record_id} AND (message_id IS NULL OR message_id = {message_id})))"
        )
        .update()
        .await
        .map_err(unavailable)?;
        if updated > 0 {
            return Ok(true);
        }
        Ok(db::query!(
            "SELECT id FROM admin_integration_results WHERE provider = {provider}
             AND credential_ref = {credential_ref} AND message_id = {message_id}
             AND ({record_id}::text IS NULL OR id = {record_id})"
        )
        .use_write_connection()
        .select_one()
        .await
        .map_err(unavailable)?
        .is_some())
    }

    pub(crate) async fn prune_integration_batch(
        &self,
        family: IntegrationFamily,
        cutoff: i64,
    ) -> Result<u64, ApiError> {
        let family = family.code();
        db::query!(
            "DELETE FROM admin_integration_results WHERE id IN (
            SELECT id FROM admin_integration_results WHERE family = {family} AND occurred_at < \
             {cutoff}
            ORDER BY occurred_at, id LIMIT 1000)"
        )
        .delete()
        .await
        .map_err(unavailable)
    }
}

fn result_row(row: &AnyRow) -> Result<TestResult, ApiError> {
    let provider: i32 = row.try_get("provider").map_err(unavailable)?;
    let status: String = row.try_get("status").map_err(unavailable)?;
    let key = row.try_get("send_key").map_err(unavailable)?;
    let digest: Option<String> = row.try_get("send_digest").map_err(unavailable)?;
    Ok(TestResult {
        send: digest.map(|digest| send::Binding { key, digest }),
        id: row.try_get("id").map_err(unavailable)?,
        provider: IntegrationProvider::try_from(provider).map_err(unavailable)?,
        operation: row.try_get("operation").map_err(unavailable)?,
        status: ResultStatus::from_code(&status)?,
        target: row.try_get("target").map_err(unavailable)?,
        reason: row.try_get("reason").map_err(unavailable)?,
        occurred_at: row.try_get("occurred_at").map_err(unavailable)?,
        credential_ref: row.try_get("credential_ref").map_err(unavailable)?,
        message_id: row.try_get("message_id").map_err(unavailable)?,
        sms_target_ciphertext: row.try_get("sms_target_ciphertext").map_err(unavailable)?,
    })
}

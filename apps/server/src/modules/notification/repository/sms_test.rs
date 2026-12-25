//! Atomic session-bound test challenges. No recipient or OTP plaintext enters SQL.

use laravel::db;

use crate::{
    domain::{ApiError, BusinessCode},
    modules::notification::domain::sms_test::{
        SmsFixtureRevision, SmsTestChallenge, check_cooldown, expired,
    },
    proto::admin::v1::VerifySmsSceneTestRequest,
    service::Clock,
    sql_store::{SqlStore, recover_api_error, unavailable},
    store::WriteAuth,
};

impl SqlStore {
    pub(crate) async fn reserve_sms_test(
        &self,
        challenge: SmsTestChallenge,
        revisions: SmsFixtureRevision,
        auth: &WriteAuth<'_>,
        clock: &dyn Clock,
    ) -> Result<(), ApiError> {
        db::transaction(async |_tx| {
            self.lock_sensitive_write().await?;
            let now = clock.now_utc();
            self.authorize_locked(auth, now).await?;
            let matched = db::query!("SELECT EXISTS(SELECT 1 FROM admin_sms_scenes AS s
                JOIN admin_notification_templates AS t ON t.provider = s.provider AND t.template_id = s.template_id
                JOIN admin_integration_configs AS c ON c.provider = s.provider WHERE s.id = {challenge.scene_id}
                AND s.revision = {revisions.scene} AND t.revision = {revisions.template} AND c.revision = {revisions.channel})")
                .use_write_connection().scalar::<bool>().await.map_err(unavailable)?.unwrap_or(false);
            if !matched {
                return Err(ApiError::new(BusinessCode::RevisionConflict).into());
            }
            let timestamp = now.unix_timestamp();
            db::query!("DELETE FROM admin_sms_scene_challenges WHERE resend_at <= {timestamp} AND expires_at <= {timestamp}")
                .delete().await.map_err(unavailable)?;
            let resend_at = db::query!("SELECT resend_at FROM admin_sms_scene_challenges
                WHERE scene_id = {challenge.scene_id} AND target_digest = {challenge.target_digest}")
                .use_write_connection().scalar::<i64>().await.map_err(unavailable)?;
            if let Some(resend_at) = resend_at {
                check_cooldown(resend_at, timestamp)?;
            }
            db::query!("INSERT INTO admin_sms_scene_challenges
                (id, scene_id, target_digest, session_id, code_digest, expires_at, resend_at, attempts, delivered)
                VALUES ({challenge.id}, {challenge.scene_id}, {challenge.target_digest}, {challenge.session_id},
                 {challenge.code_digest}, {challenge.expires_at}, {challenge.resend_at}, {challenge.attempts}, false)
                ON CONFLICT (scene_id, target_digest) DO UPDATE SET id = EXCLUDED.id, session_id = EXCLUDED.session_id,
                code_digest = EXCLUDED.code_digest, expires_at = EXCLUDED.expires_at, resend_at = EXCLUDED.resend_at,
                attempts = EXCLUDED.attempts, delivered = false").insert().await.map_err(unavailable)?;
            Ok(())
        }).await.map_err(|error| recover_api_error(&error))
    }

    pub(crate) async fn mark_sms_test_delivered(
        &self,
        id: &str,
        auth: &WriteAuth<'_>,
        clock: &dyn Clock,
    ) -> Result<(), ApiError> {
        db::transaction(async |_tx| {
            self.lock_sensitive_write().await?;
            self.authorize_locked(auth, clock.now_utc()).await?;
            let changed = db::query!(
                "UPDATE admin_sms_scene_challenges SET delivered = true WHERE id = {id}"
            )
            .update()
            .await
            .map_err(unavailable)?;
            if changed != 1 {
                return Err(expired().into());
            }
            Ok(())
        })
        .await
        .map_err(|error| recover_api_error(&error))
    }

    pub(crate) async fn verify_sms_test(
        &self,
        request: &VerifySmsSceneTestRequest,
        session_id: &str,
        candidate: &str,
        auth: &WriteAuth<'_>,
        clock: &dyn Clock,
    ) -> Result<(), ApiError> {
        db::transaction(async |_tx| {
            self.lock_sensitive_write().await?;
            let now = clock.now_utc();
            self.authorize_locked(auth, now).await?;
            let id = &request.challenge_id;
            let row = db::query!(
                "SELECT scene_id, target_digest, session_id, code_digest, expires_at,
                resend_at, attempts, delivered FROM admin_sms_scene_challenges WHERE id = {id}"
            )
            .use_write_connection()
            .select_one()
            .await
            .map_err(unavailable)?
            .ok_or_else(expired)?;
            let mut record = SmsTestChallenge {
                id: id.clone(),
                scene_id: row.try_get("scene_id").map_err(unavailable)?,
                target_digest: row.try_get("target_digest").map_err(unavailable)?,
                session_id: row.try_get("session_id").map_err(unavailable)?,
                code_digest: row.try_get("code_digest").map_err(unavailable)?,
                expires_at: row.try_get("expires_at").map_err(unavailable)?,
                resend_at: row.try_get("resend_at").map_err(unavailable)?,
                attempts: row.try_get("attempts").map_err(unavailable)?,
                delivered: row.try_get("delivered").map_err(unavailable)?,
            };
            let previous = record.attempts;
            let result = record.verify(request, session_id, candidate, now.unix_timestamp());
            if record.attempts != previous {
                db::query!(
                    "UPDATE admin_sms_scene_challenges SET attempts = {record.attempts} WHERE id \
                     = {id}"
                )
                .update()
                .await
                .map_err(unavailable)?;
            }
            Ok(result)
        })
        .await
        .map_err(|error| recover_api_error(&error))?
    }
}

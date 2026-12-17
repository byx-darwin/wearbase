//! Transactional authenticator rotation and old step-up grant revocation.

use laravel::db;
use secrecy::ExposeSecret;
use time::OffsetDateTime;

use super::{SqlStore, recover_api_error};
use crate::{
    domain::{ApiError, audit::AuditWrite, confirmation::credential_digest, totp::Check},
    proto::admin::v1,
    store::{
        SessionRecord,
        replacement::{ReplacementTicket, check_challenge, expired, unavailable, write_auth},
    },
};

impl SqlStore {
    // Login reads need the same row lock so an old code checked before a
    // rotation can never record a step against the newly installed secret.
    pub(super) async fn lock_totp_binding(&self, user_id: &str) -> Result<(), ApiError> {
        db::query!("SELECT user_id FROM totp_bindings WHERE user_id = {user_id} FOR UPDATE")
            .use_write_connection()
            .select_one()
            .await
            .map_err(unavailable)?
            .ok_or_else(expired)?;
        Ok(())
    }

    pub(crate) async fn begin_totp_replacement(
        &self,
        session: &SessionRecord,
        request: &v1::BeginTotpReplacementRequest,
        now: OffsetDateTime,
        expires_at: OffsetDateTime,
    ) -> Result<v1::BeginTotpReplacementResponse, ApiError> {
        let record = self.short_term.challenge(&request.challenge, now).await?;
        check_challenge(record.as_ref(), session, now)?;
        let response = db::transaction(async |_| {
            self.authorize(&write_auth(session), now).await?;
            let challenge = &request.challenge;
            let user_id = &session.user_id;
            let now_unix = now.unix_timestamp();
            let consumed = db::query!(
                "INSERT INTO totp_challenge_consumptions (challenge, user_id, consumed_at)
                 VALUES ({challenge}, {user_id}, {now_unix}) ON CONFLICT (challenge) DO NOTHING"
            )
            .insert()
            .await
            .map_err(unavailable)?;
            if consumed.rows_affected() == 0 {
                return Err(expired().into());
            }
            self.lock_totp_binding(user_id).await?;
            let binding = self.totp_binding(user_id).await?.ok_or_else(expired)?;
            let step = binding.fresh_step(&request.code, now, Check::OldDevice)?;
            let response = ReplacementTicket::issue(&binding, session, expires_at)?;
            self.record_totp_step(user_id, step, now, Check::OldDevice)
                .await?;
            Ok(response)
        })
        .await
        .map_err(|error| recover_api_error(&error))?;
        // This Redis cleanup is optional after PostgreSQL records consumption.
        let _ = self.short_term.remove_challenge(&request.challenge).await;
        Ok(response)
    }

    pub(crate) async fn confirm_totp_replacement(
        &self,
        session: &SessionRecord,
        ticket: &ReplacementTicket,
        code: &str,
        now: OffsetDateTime,
        event: Option<&AuditWrite>,
    ) -> Result<(), ApiError> {
        db::transaction(async |_| {
            self.authorize(&write_auth(session), now).await?;
            let user_id = &session.user_id;
            self.lock_totp_binding(user_id).await?;
            let binding = self.totp_binding(user_id).await?.ok_or_else(expired)?;
            let replacement = ticket.verify(&binding, code, now)?;
            let secret = laravel::crypt::encrypt_string(replacement.secret.expose_secret())
                .map_err(unavailable)?;
            let step = replacement
                .last_step
                .and_then(|step| i64::try_from(step).ok())
                .ok_or_else(ApiError::internal)?;
            db::query!(
                "UPDATE totp_bindings SET secret = {secret}, last_step = {step} WHERE user_id = \
                 {user_id}"
            )
            .update()
            .await
            .map_err(unavailable)?;
            Self::revoke_totp_grants(user_id).await?;
            if let Some(event) = event {
                self.append_audit(&event.event).await?;
            }
            Ok(())
        })
        .await
        .map_err(|error| recover_api_error(&error))
    }

    pub(super) async fn revoke_totp_grants(user_id: &str) -> Result<(), ApiError> {
        let rows = db::query!("SELECT token FROM admin_sessions WHERE user_id = {user_id}")
            .use_write_connection()
            .select()
            .await
            .map_err(unavailable)?;
        for row in rows {
            let token: String = row.try_get("token").map_err(unavailable)?;
            let key = credential_digest(&token)?;
            db::query!(
                "DELETE FROM admin_confirmations WHERE session = {key} AND method LIKE 'step_up.%'"
            )
            .delete()
            .await
            .map_err(unavailable)?;
        }
        Ok(())
    }
}

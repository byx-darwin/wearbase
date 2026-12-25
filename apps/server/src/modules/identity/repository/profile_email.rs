//! PostgreSQL transactions for user-owned email and verification state.

use laravel::db;
use time::OffsetDateTime;

use crate::{
    domain::ApiError,
    modules::{
        audit::domain::AuditWrite,
        identity::email::{ProfileEmail, expired, unavailable},
    },
    proto::admin::v1,
    sql_store::{SqlStore, recover_api_error},
    store::SessionRecord,
};

impl SqlStore {
    pub(crate) async fn profile_email(
        &self,
        session: &SessionRecord,
    ) -> Result<v1::GetProfileEmailResponse, ApiError> {
        let user_id = &session.user_id;
        let ciphertext: Option<String> = db::query!(
            "SELECT encrypted_state FROM admin_profile_emails WHERE user_id = {user_id}"
        )
        .use_write_connection()
        .scalar()
        .await
        .map_err(unavailable)?;
        ciphertext.as_deref().map_or_else(
            || Ok(v1::GetProfileEmailResponse::default()),
            |ciphertext| ProfileEmail::open(ciphertext).map(|state| state.view()),
        )
    }

    pub(crate) async fn issue_profile_email(
        &self,
        session: &SessionRecord,
        target: &str,
        now: OffsetDateTime,
    ) -> Result<(v1::SendProfileEmailCodeResponse, String), ApiError> {
        db::transaction(async |_| {
            self.authorize_locked(&session.self_service_auth(), now)
                .await?;
            let user_id = &session.user_id;
            let default = ProfileEmail::default().seal()?;
            db::query!(
                "INSERT INTO admin_profile_emails (user_id, encrypted_state)
                        VALUES ({user_id}, {default}) ON CONFLICT (user_id) DO NOTHING"
            )
            .insert()
            .await
            .map_err(unavailable)?;
            let mut state = Self::lock_profile_email(user_id)
                .await?
                .ok_or_else(expired)?;
            let response = state.issue(session, target, now)?;
            Self::save_profile_email(user_id, &state).await?;
            Ok(response)
        })
        .await
        .map_err(|error| recover_api_error(&error))
    }

    pub(crate) async fn cancel_profile_email(
        &self,
        session: &SessionRecord,
        challenge: &str,
        now: OffsetDateTime,
    ) -> Result<(), ApiError> {
        db::transaction(async |_| {
            self.authorize_locked(&session.self_service_auth(), now)
                .await?;
            let user_id = &session.user_id;
            if let Some(mut state) = Self::lock_profile_email(user_id).await? {
                state.cancel(challenge);
                Self::save_profile_email(user_id, &state).await?;
            }
            Ok(())
        })
        .await
        .map_err(|error| recover_api_error(&error))
    }

    pub(crate) async fn confirm_profile_email(
        &self,
        session: &SessionRecord,
        request: &v1::ConfirmProfileEmailRequest,
        now: OffsetDateTime,
        event: Option<&AuditWrite>,
    ) -> Result<v1::GetProfileEmailResponse, ApiError> {
        db::transaction(async |_| {
            self.authorize_locked(&session.self_service_auth(), now)
                .await?;
            let user_id = &session.user_id;
            let mut state = Self::lock_profile_email(user_id)
                .await?
                .ok_or_else(expired)?;
            let result = state.confirm(session, request, now);
            // Commit attempt counts even when code validation was rejected.
            Self::save_profile_email(user_id, &state).await?;
            if result.is_ok()
                && let Some(event) = event
            {
                self.append_audit(&event.event).await?;
            }
            Ok(result)
        })
        .await
        .map_err(|error| recover_api_error(&error))?
    }

    async fn lock_profile_email(user_id: &str) -> Result<Option<ProfileEmail>, ApiError> {
        let ciphertext: Option<String> = db::query!(
            "SELECT encrypted_state FROM admin_profile_emails WHERE user_id = {user_id} FOR UPDATE"
        )
        .use_write_connection()
        .scalar()
        .await
        .map_err(unavailable)?;
        ciphertext.as_deref().map(ProfileEmail::open).transpose()
    }

    async fn save_profile_email(user_id: &str, state: &ProfileEmail) -> Result<(), ApiError> {
        let ciphertext = state.seal()?;
        db::query!(
            "UPDATE admin_profile_emails SET encrypted_state = {ciphertext} WHERE user_id = \
             {user_id}"
        )
        .update()
        .await
        .map_err(unavailable)?;
        Ok(())
    }
}

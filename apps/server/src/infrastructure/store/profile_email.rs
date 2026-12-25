//! In-memory and PostgreSQL dispatch for profile email verification.

use time::OffsetDateTime;

use super::{SessionRecord, Store, sessions::check_memory_session};
use crate::{
    domain::ApiError,
    modules::{
        audit::domain::AuditWrite,
        identity::email::{ProfileEmail, expired},
    },
    proto::admin::v1,
};

impl Store {
    pub(crate) async fn profile_email(
        &self,
        session: &SessionRecord,
    ) -> Result<v1::GetProfileEmailResponse, ApiError> {
        match self {
            Self::Memory(store) => Ok(store
                .lock()
                .await
                .profile_emails
                .get(&session.user_id)
                .map_or_else(v1::GetProfileEmailResponse::default, ProfileEmail::view)),
            Self::Sql(store) => store.profile_email(session).await,
        }
    }

    pub(crate) async fn issue_profile_email(
        &self,
        session: &SessionRecord,
        target: &str,
        now: OffsetDateTime,
    ) -> Result<(v1::SendProfileEmailCodeResponse, String), ApiError> {
        match self {
            Self::Memory(store) => {
                let mut db = store.lock().await;
                check_memory_session(&db, session, now)?;
                db.profile_emails
                    .entry(session.user_id.clone())
                    .or_default()
                    .issue(session, target, now)
            }
            Self::Sql(store) => store.issue_profile_email(session, target, now).await,
        }
    }

    pub(crate) async fn cancel_profile_email(
        &self,
        session: &SessionRecord,
        challenge: &str,
        now: OffsetDateTime,
    ) -> Result<(), ApiError> {
        match self {
            Self::Memory(store) => {
                let mut db = store.lock().await;
                check_memory_session(&db, session, now)?;
                if let Some(state) = db.profile_emails.get_mut(&session.user_id) {
                    state.cancel(challenge);
                }
                Ok(())
            }
            Self::Sql(store) => store.cancel_profile_email(session, challenge, now).await,
        }
    }

    pub(crate) async fn confirm_profile_email(
        &self,
        session: &SessionRecord,
        request: &v1::ConfirmProfileEmailRequest,
        now: OffsetDateTime,
        audit: Option<&AuditWrite>,
    ) -> Result<v1::GetProfileEmailResponse, ApiError> {
        match self {
            Self::Memory(store) => {
                let mut db = store.lock().await;
                check_memory_session(&db, session, now)?;
                let state = db
                    .profile_emails
                    .get_mut(&session.user_id)
                    .ok_or_else(expired)?;
                let view = state.confirm(session, request, now)?;
                if let Some(audit) = audit {
                    db.audit.append(audit);
                }
                Ok(view)
            }
            Self::Sql(store) => {
                store
                    .confirm_profile_email(session, request, now, audit)
                    .await
            }
        }
    }
}

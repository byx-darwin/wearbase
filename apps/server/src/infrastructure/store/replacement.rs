//! Store dispatch and memory transactions for authenticator replacement.

use time::OffsetDateTime;

use super::{SessionRecord, Store, sessions::check_memory_session};
use crate::{
    domain::ApiError,
    modules::{
        audit::domain::AuditWrite,
        identity::replacement::{ReplacementTicket, check_challenge, expired},
    },
    proto::admin::v1,
};

impl Store {
    pub(crate) async fn begin_totp_replacement(
        &self,
        session: &SessionRecord,
        request: &v1::BeginTotpReplacementRequest,
        now: OffsetDateTime,
        expires_at: OffsetDateTime,
    ) -> Result<v1::BeginTotpReplacementResponse, ApiError> {
        match self {
            Self::Memory(store) => {
                let mut state = store.lock().await;
                check_memory_session(&state, session, now)?;
                check_challenge(state.challenges.get(&request.challenge), session, now)?;
                let binding = state.totp.get(&session.user_id).ok_or_else(expired)?;
                let response = ReplacementTicket::issue(binding, session, expires_at)?;
                state.challenges.remove(&request.challenge);
                Ok(response)
            }
            Self::Sql(store) => {
                store
                    .begin_totp_replacement(session, request, now, expires_at)
                    .await
            }
        }
    }

    pub(crate) async fn confirm_totp_replacement(
        &self,
        session: &SessionRecord,
        ticket: &ReplacementTicket,
        now: OffsetDateTime,
        event: Option<&AuditWrite>,
    ) -> Result<(), ApiError> {
        match self {
            Self::Memory(store) => {
                let mut state = store.lock().await;
                check_memory_session(&state, session, now)?;
                let binding = state.totp.get(&session.user_id).ok_or_else(expired)?;
                let replacement = ticket.verify(binding, now)?;
                state.totp.insert(session.user_id.clone(), replacement);
                if let Some(event) = event {
                    state.audit.append(event);
                }
                Ok(())
            }
            Self::Sql(store) => {
                store
                    .confirm_totp_replacement(session, ticket, now, event)
                    .await
            }
        }
    }
}

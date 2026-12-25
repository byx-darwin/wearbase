//! In-memory navigation overrides and store dispatch.

use time::OffsetDateTime;

use super::{Store, WriteAuth, authorize_inner};
use crate::{
    domain::ApiError,
    modules::{audit::domain::AuditWrite, iam::menu_rules::update},
    proto::admin::v1::{MenuRuleItem, SaveMenuRuleRequest},
};

impl Store {
    pub(crate) async fn menu_rules(&self) -> Result<Vec<MenuRuleItem>, ApiError> {
        match self {
            Self::Memory(store) => Ok(store.lock().await.menu_rules.values().cloned().collect()),
            Self::Sql(store) => store.menu_rules().await,
        }
    }

    pub(crate) async fn save_menu_rule(
        &self,
        request: &SaveMenuRuleRequest,
        expected: i64,
        auth: &WriteAuth<'_>,
        now: OffsetDateTime,
        audit: Option<&AuditWrite>,
    ) -> Result<MenuRuleItem, ApiError> {
        match self {
            Self::Memory(store) => {
                let mut state = store.lock().await;
                authorize_inner(&state, auth, now)?;
                let previous = state
                    .menu_rules
                    .get(&request.path)
                    .map_or(0, |item| item.revision);
                let next = update(request, previous, expected)?;
                state.menu_rules.insert(next.path.clone(), next.clone());
                if let Some(audit) = audit {
                    state.audit.append(audit);
                }
                Ok(next)
            }
            Self::Sql(store) => {
                store
                    .save_menu_rule(request, expected, auth, now, audit)
                    .await
            }
        }
    }
}

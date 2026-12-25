//! Store dispatch and in-memory behavior for quota.

use super::{
    ApiError, Endpoint, HashMap, OffsetDateTime, Quota, QuotaRule, RequestRules, RuleTarget,
    RuleWithDefault, Store, WriteAuth, actor_grant_scope, authorize_inner, quota_rule,
};

#[allow(
    clippy::missing_errors_doc,
    reason = "delegates forward each backend's own documented errors; the enum adds no new error \
              cases"
)]
impl Store {
    pub(crate) async fn request_rules(
        &self,
        endpoint: Endpoint,
        token: Option<&str>,
        now: OffsetDateTime,
    ) -> Result<RequestRules, ApiError> {
        match self {
            Self::Memory(store) => {
                let state = store.lock().await;
                let session = token
                    .and_then(|token| state.sessions.get(token))
                    .filter(|session| session.expires_at > now);
                let rpc_allowed = !endpoint.role_scoped()
                    || session.is_none_or(|session| {
                        actor_grant_scope(&state, &session.user_id).allows_rpc(endpoint.name())
                    });
                let personal = session.and_then(|session| {
                    let rule = state.personal_rules.get(&session.user_id)?;
                    rule.quota.map(|_| (session.user_id.clone(), *rule))
                });
                Ok(RequestRules {
                    rpc_allowed,
                    endpoint: state
                        .endpoint_rules
                        .get(&endpoint)
                        .copied()
                        .unwrap_or_default(),
                    default: state.default_quota_rule,
                    personal,
                })
            }
            Self::Sql(store) => store.request_rules(endpoint, token, now).await,
        }
    }

    pub(crate) async fn get_quota_rule(
        &self,
        target: RuleTarget<'_>,
        auth: &WriteAuth<'_>,
        clock: &dyn crate::service::Clock,
    ) -> Result<RuleWithDefault, ApiError> {
        match self {
            Self::Memory(store) => {
                let state = store.lock().await;
                authorize_inner(&state, auth, clock.now_utc())?;
                Ok(RuleWithDefault {
                    rule: quota_rule(&state, target)?,
                    default: state.default_quota_rule,
                })
            }
            Self::Sql(store) => store.get_quota_rule(target, auth, clock).await,
        }
    }

    pub(crate) async fn list_endpoint_rules(
        &self,
        auth: &WriteAuth<'_>,
        clock: &dyn crate::service::Clock,
    ) -> Result<(HashMap<Endpoint, QuotaRule>, QuotaRule), ApiError> {
        match self {
            Self::Memory(store) => {
                let state = store.lock().await;
                authorize_inner(&state, auth, clock.now_utc())?;
                Ok((state.endpoint_rules.clone(), state.default_quota_rule))
            }
            Self::Sql(store) => store.list_endpoint_rules(auth, clock).await,
        }
    }

    pub(crate) async fn set_quota_rule(
        &self,
        target: RuleTarget<'_>,
        quota: Option<Quota>,
        expected_revision: i64,
        auth: &WriteAuth<'_>,
        clock: &dyn crate::service::Clock,
    ) -> Result<RuleWithDefault, ApiError> {
        match self {
            Self::Memory(store) => {
                let mut state = store.lock().await;
                authorize_inner(&state, auth, clock.now_utc())?;
                let revision = quota_rule(&state, target)?.next_revision(expected_revision)?;
                let rule = QuotaRule { revision, quota };
                match target {
                    RuleTarget::Endpoint(endpoint) => {
                        state.endpoint_rules.insert(endpoint, rule);
                    }
                    RuleTarget::User(id) => {
                        state.personal_rules.insert(id.to_owned(), rule);
                    }
                }
                Ok(RuleWithDefault {
                    rule,
                    default: state.default_quota_rule,
                })
            }
            Self::Sql(store) => {
                store
                    .set_quota_rule(target, quota, expected_revision, auth, clock)
                    .await
            }
        }
    }

    pub(crate) async fn set_default_quota_rule(
        &self,
        quota: Quota,
        expected_revision: i64,
        auth: &WriteAuth<'_>,
        clock: &dyn crate::service::Clock,
    ) -> Result<QuotaRule, ApiError> {
        match self {
            Self::Memory(store) => {
                let mut state = store.lock().await;
                authorize_inner(&state, auth, clock.now_utc())?;
                let revision = state.default_quota_rule.next_revision(expected_revision)?;
                let rule = QuotaRule {
                    revision,
                    quota: Some(quota),
                };
                state.default_quota_rule = rule;
                Ok(rule)
            }
            Self::Sql(store) => {
                store
                    .set_default_quota_rule(quota, expected_revision, auth, clock)
                    .await
            }
        }
    }
}

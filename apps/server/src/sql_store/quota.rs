//! PostgreSQL quota rules and resolution from active session credentials.

use std::collections::HashMap;

use super::SqlStore;
use crate::{
    domain::{
        ApiError, BusinessCode,
        quota::{Endpoint, Quota, QuotaRule, RequestRules, RuleTarget},
    },
    service::Clock,
    store::WriteAuth,
};

fn unavailable() -> ApiError {
    ApiError::new(BusinessCode::ServiceUnavailable)
}

impl SqlStore {
    pub(crate) async fn request_rules(
        &self,
        endpoint: Endpoint,
        token: Option<&str>,
        now: time::OffsetDateTime,
    ) -> Result<RequestRules, ApiError> {
        use laravel::db;
        let name = endpoint.name();
        let now = now.unix_timestamp();
        let row = db::query!(
            "SELECT e.revision, e.max_requests, e.window_seconds, p.user_id,
                    p.revision AS personal_revision, p.max_requests AS personal_max,
                    p.window_seconds AS personal_window
             FROM (VALUES (CAST({name} AS text))) AS target(endpoint)
             LEFT JOIN admin_endpoint_limits e ON e.endpoint = target.endpoint
             LEFT JOIN admin_sessions s ON s.token = {token} AND s.expires_at > {now}
             LEFT JOIN admin_personal_limits p ON p.user_id = s.user_id AND p.max_requests IS NOT \
             NULL"
        )
        .use_write_connection()
        .select_one()
        .await
        .map_err(|_| unavailable())?
        .ok_or_else(unavailable)?;
        let endpoint = row_rule(&row)?;
        let user_id: Option<String> = row.try_get("user_id").map_err(|_| unavailable())?;
        let personal = user_id
            .map(|id| -> Result<_, ApiError> {
                let rule = rule_from_columns(
                    row.try_get("personal_revision")
                        .map_err(|_| unavailable())?,
                    row.try_get("personal_max").map_err(|_| unavailable())?,
                    row.try_get("personal_window").map_err(|_| unavailable())?,
                )?;
                Ok((id, rule))
            })
            .transpose()?;
        Ok(RequestRules { endpoint, personal })
    }

    async fn target_rule(&self, target: RuleTarget<'_>) -> Result<QuotaRule, ApiError> {
        use laravel::db;
        let row = match target {
            RuleTarget::Endpoint(endpoint) => {
                let name = endpoint.name();
                db::query!(
                    "SELECT revision, max_requests, window_seconds FROM admin_endpoint_limits
                     WHERE endpoint = {name}"
                )
                .use_write_connection()
                .select_one()
                .await
                .map_err(|_| unavailable())?
            }
            RuleTarget::User(user_id) => {
                let row = db::query!(
                    "SELECT p.revision, p.max_requests, p.window_seconds FROM users u
                     LEFT JOIN admin_personal_limits p ON p.user_id = u.id WHERE u.id = {user_id}"
                )
                .use_write_connection()
                .select_one()
                .await
                .map_err(|_| unavailable())?;
                Some(row.ok_or_else(|| ApiError::new(BusinessCode::NotFound))?)
            }
        };
        row.as_ref()
            .map_or_else(|| Ok(QuotaRule::default()), row_rule)
    }

    pub(crate) async fn get_quota_rule(
        &self,
        target: RuleTarget<'_>,
        auth: &WriteAuth<'_>,
        clock: &dyn Clock,
    ) -> Result<QuotaRule, ApiError> {
        laravel::db::transaction(async |_tx| {
            self.lock_sensitive_write().await?;
            self.authorize_locked(auth, clock.now_utc()).await?;
            Ok(self.target_rule(target).await?)
        })
        .await
        .map_err(|error| super::recover_api_error(&error))
    }

    pub(crate) async fn list_endpoint_rules(
        &self,
        auth: &WriteAuth<'_>,
        clock: &dyn Clock,
    ) -> Result<HashMap<Endpoint, QuotaRule>, ApiError> {
        use laravel::db;
        db::transaction(async |_tx| {
            self.lock_sensitive_write().await?;
            self.authorize_locked(auth, clock.now_utc()).await?;
            let rows = db::query!(
                "SELECT endpoint, revision, max_requests, window_seconds FROM \
                 admin_endpoint_limits"
            )
            .use_write_connection()
            .select()
            .await
            .map_err(|_| unavailable())?;
            let mut rules = HashMap::new();
            for row in &rows {
                let name: String = row.try_get("endpoint").map_err(|_| unavailable())?;
                if let Some(endpoint) = Endpoint::parse(&name) {
                    rules.insert(endpoint, row_rule(row)?);
                }
            }
            Ok(rules)
        })
        .await
        .map_err(|error| super::recover_api_error(&error))
    }

    pub(crate) async fn set_quota_rule(
        &self,
        target: RuleTarget<'_>,
        quota: Option<Quota>,
        expected_revision: i64,
        auth: &WriteAuth<'_>,
        clock: &dyn Clock,
    ) -> Result<QuotaRule, ApiError> {
        use laravel::db;
        db::transaction(async |_tx| {
            self.lock_sensitive_write().await?;
            self.authorize_locked(auth, clock.now_utc()).await?;
            let current = self.target_rule(target).await?;
            let revision = current.next_revision(expected_revision)?;
            let max_requests = quota
                .map(|quota| i32::try_from(quota.max_requests))
                .transpose()
                .map_err(|_| ApiError::new(BusinessCode::InternalError))?;
            let window_seconds = quota
                .map(|quota| i32::try_from(quota.window_seconds))
                .transpose()
                .map_err(|_| ApiError::new(BusinessCode::InternalError))?;
            let updated = match target {
                RuleTarget::Endpoint(endpoint) => {
                    let name = endpoint.name();
                    db::query!(
                        "INSERT INTO admin_endpoint_limits (endpoint, revision, max_requests, \
                         window_seconds)
                         VALUES ({name}, {revision}, {max_requests}, {window_seconds})
                         ON CONFLICT (endpoint) DO UPDATE SET revision = EXCLUDED.revision,
                           max_requests = EXCLUDED.max_requests, window_seconds = \
                         EXCLUDED.window_seconds
                         WHERE admin_endpoint_limits.revision = {expected_revision}"
                    )
                    .insert()
                    .await
                }
                RuleTarget::User(user_id) => {
                    db::query!(
                        "INSERT INTO admin_personal_limits (user_id, revision, max_requests, \
                         window_seconds)
                     VALUES ({user_id}, {revision}, {max_requests}, {window_seconds})
                     ON CONFLICT (user_id) DO UPDATE SET revision = EXCLUDED.revision,
                       max_requests = EXCLUDED.max_requests, window_seconds = \
                         EXCLUDED.window_seconds
                     WHERE admin_personal_limits.revision = {expected_revision}"
                    )
                    .insert()
                    .await
                }
            }
            .map_err(|_| unavailable())?;
            if updated.rows_affected() == 0 {
                return Err(ApiError::new(BusinessCode::RevisionConflict).into());
            }
            Ok(QuotaRule { revision, quota })
        })
        .await
        .map_err(|error| super::recover_api_error(&error))
    }
}

fn row_rule(row: &laravel::db::AnyRow) -> Result<QuotaRule, ApiError> {
    rule_from_columns(
        row.try_get("revision").map_err(|_| unavailable())?,
        row.try_get("max_requests").map_err(|_| unavailable())?,
        row.try_get("window_seconds").map_err(|_| unavailable())?,
    )
}

fn rule_from_columns(
    revision: Option<i64>,
    max_requests: Option<i32>,
    window_seconds: Option<i32>,
) -> Result<QuotaRule, ApiError> {
    let quota = match (max_requests, window_seconds) {
        (None, None) => None,
        (Some(max_requests), Some(window_seconds)) => Some(Quota {
            max_requests: u32::try_from(max_requests).map_err(|_| unavailable())?,
            window_seconds: u32::try_from(window_seconds).map_err(|_| unavailable())?,
        }),
        _ => return Err(unavailable()),
    };
    Ok(QuotaRule {
        revision: revision.unwrap_or_default(),
        quota,
    })
}

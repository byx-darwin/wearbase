//! PostgreSQL rule edits, scoped reads and durable evaluation leases.

mod delivery;
mod evaluation;
pub(crate) use delivery::{finish_delivery, next_delivery};
pub(super) use evaluation::{claim, finish};
use laravel::db::{self, AnyRow};
use time::{Duration, OffsetDateTime};

use super::alerts::{ENABLE, source};
use crate::{
    domain::{ApiError, BusinessCode, Permission, invalid},
    modules::{audit::domain::AuditWrite, iam::security::write_auth},
    proto::admin::v1::{AlertEvent, AlertQuery, AlertResult, AlertRule},
    service::{AppState, Principal, rfc3339},
    shared::random::random_hex,
    sql_store::{SqlStore, recover_api_error, unavailable},
    store::{ConfirmationConsume, SensitiveWrite, Store, WriteAuth},
};

const READ: &[Permission] = &[Permission::ObservabilityAlertsRead];
const MANAGE: &[Permission] = &[
    Permission::ObservabilityAlertsRead,
    Permission::ObservabilityAlertsManage,
];
const PREVIEW: &str = "ObservabilityService/PreviewAlertRule";
const SOURCES: [(&str, Permission, &str); 5] = [
    (
        "dashboard",
        Permission::ObservabilityDashboardRead,
        "ObservabilityService/GetOverview",
    ),
    (
        "metrics",
        Permission::ObservabilityMetricsRead,
        "ObservabilityService/GetEndpoint",
    ),
    (
        "endpoint",
        Permission::ObservabilityMetricsRead,
        "ObservabilityService/GetEndpoint",
    ),
    (
        "postgres",
        Permission::ObservabilityPostgresRead,
        "ObservabilityService/GetDependency",
    ),
    (
        "redis",
        Permission::ObservabilityRedisRead,
        "ObservabilityService/GetDependency",
    ),
];

fn denied() -> ApiError {
    ApiError::new(BusinessCode::PermissionDenied)
}
fn conflict() -> ApiError {
    ApiError::new(BusinessCode::RevisionConflict)
}
fn instant(seconds: i64) -> Result<String, ApiError> {
    OffsetDateTime::from_unix_timestamp(seconds)
        .map(rfc3339)
        .map_err(unavailable)
}

pub(super) struct Operator<'a> {
    state: &'a AppState,
    store: &'a SqlStore,
    auth: WriteAuth<'a>,
}

impl<'a> Operator<'a> {
    pub(super) fn new(
        state: &'a AppState,
        principal: &'a Principal,
        token: &'a str,
        manage: bool,
    ) -> Result<Self, ApiError> {
        let required = if manage { MANAGE } else { READ };
        if !required.iter().all(|p| principal.can(*p)) {
            return Err(denied());
        }
        let Store::Sql(store) = &state.store else {
            return Err(ApiError::new(BusinessCode::ServiceUnavailable));
        };
        Ok(Self {
            state,
            store,
            auth: write_auth(principal, token, required),
        })
    }

    // Recheck both RPC scope and domain grants on the primary under the same
    // transaction lock used by role edits, revocations and session termination.
    async fn authorize(&self, rpc: &str) -> Result<Vec<&'static str>, ApiError> {
        self.store.lock_sensitive_write().await?;
        self.store
            .authorize_locked(&self.auth, self.state.now())
            .await?;
        let roles = self
            .store
            .actor_grant_scope(self.auth.operator_user_id)
            .await?;
        if !roles.allows_rpc(rpc) {
            return Err(denied());
        }
        let permissions = self
            .store
            .permissions_for_user(self.auth.operator_user_id)
            .await?;
        let visible: Vec<_> = SOURCES
            .iter()
            .filter_map(|(name, permission, reader)| {
                (permissions.contains(permission) && roles.allows_rpc(reader)).then_some(*name)
            })
            .collect();
        if visible.is_empty() {
            return Err(denied());
        }
        Ok(visible)
    }

    pub(super) async fn list(
        &self,
        query: &AlertQuery,
        events: bool,
    ) -> Result<AlertResult, ApiError> {
        if query.offset > 1_000_000 || query.limit > 50 {
            return Err(invalid("limit", "out_of_range"));
        }
        let size = if query.limit == 0 { 25 } else { query.limit };
        let limit = i64::from(size) + 1;
        let offset = i64::from(query.offset);
        let rpc = if events {
            "ObservabilityService/ListAlertEvents"
        } else {
            "ObservabilityService/ListAlertRules"
        };
        db::transaction(async |_tx| {
            let visible = self.authorize(rpc).await?.join(",");
            let rows = if events {
                db::query!(
                    "SELECT id::text AS \
                     event_id,rule_id,name,occurred_at,value,state,detail,delivery
                    FROM observability_alert_events WHERE \
                     source=ANY(string_to_array({visible},','))
                    ORDER BY occurred_at DESC,id DESC LIMIT {limit} OFFSET {offset}"
                )
                .use_write_connection()
                .select()
                .await
            } else {
                db::query!(
                    "SELECT r.definition,s.last_window,s.last_value,s.firing,s.observation
                    FROM observability_alert_rules r JOIN observability_alert_state s ON \
                     s.rule_id=r.id
                    WHERE r.source=ANY(string_to_array({visible},','))
                    ORDER BY r.updated_at DESC,r.id DESC LIMIT {limit} OFFSET {offset}"
                )
                .use_write_connection()
                .select()
                .await
            }
            .map_err(unavailable)?;
            let mut result = AlertResult::default();
            for row in rows.iter().take(size as usize) {
                if events {
                    result.events.push(event_row(row)?);
                } else {
                    result.rules.push(rule_row(row)?);
                }
            }
            if rows.len() > size as usize {
                result.next_offset = query.offset + size;
            }
            Ok(result)
        })
        .await
        .map_err(|e| recover_api_error(&e))
    }

    async fn checked(&self, q: &AlertQuery, rpc: &str) -> Result<AlertRule, ApiError> {
        let visible = self.authorize(rpc).await?;
        let id = q.rule.as_ref().map_or(q.id.as_str(), |r| r.id.as_str());
        let current = if id.is_empty() {
            None
        } else {
            let row = db::query!(
                "SELECT definition,source FROM observability_alert_rules WHERE id={id} FOR UPDATE"
            )
            .use_write_connection()
            .select_one()
            .await
            .map_err(unavailable)?
            .ok_or_else(denied)?;
            let active = definition(&row)?;
            if !visible.contains(&source(&active)) {
                return Err(denied());
            }
            if active.revision != q.expected_revision {
                return Err(conflict());
            }
            Some(active)
        };
        let mut candidate = if let Some(rule) = &q.rule {
            let mut draft = rule.clone();
            draft.enabled = false;
            draft
        } else {
            let mut active = current.ok_or_else(conflict)?;
            if active.enabled == q.enabled {
                return Err(conflict());
            }
            active.enabled = q.enabled;
            active
        };
        let group = source(&candidate);
        if !visible.contains(&group) {
            return Err(denied());
        }
        if db::query!(
            "SELECT id FROM observability_alert_rules WHERE source={group} AND \
             name={candidate.name} AND id<>{id}"
        )
        .use_write_connection()
        .select_one()
        .await
        .map_err(unavailable)?
        .is_some()
        {
            return Err(conflict());
        }
        candidate.revision = q.expected_revision;
        candidate.evaluated_at.clear();
        candidate.last_value = None;
        let status = if candidate.enabled {
            "unknown"
        } else {
            "disabled"
        };
        status.clone_into(&mut candidate.state);
        Ok(candidate)
    }

    pub(super) async fn draft(&self, q: &AlertQuery) -> Result<AlertRule, ApiError> {
        db::transaction(async |_tx| Ok(self.checked(q, PREVIEW).await?))
            .await
            .map_err(|e| recover_api_error(&e))
    }

    pub(super) async fn issue(&self, q: &AlertQuery, action: &str) -> Result<String, ApiError> {
        db::transaction(async |_tx| {
            let draft = self.checked(q, PREVIEW).await?;
            let change = serde_json::to_string(&draft).map_err(unavailable)?;
            let token = self
                .store
                .issue_confirmation(
                    self.auth.session_token,
                    action,
                    &draft.id,
                    &change,
                    i64::from(draft.revision),
                    self.state.now() + Duration::minutes(5),
                )
                .await?;
            Ok(token.token)
        })
        .await
        .map_err(|e| recover_api_error(&e))
    }

    pub(super) async fn save(
        &self,
        q: &AlertQuery,
        action: &str,
        audit: &AuditWrite,
    ) -> Result<AlertResult, ApiError> {
        db::transaction(async |_tx| {
            let mut rule = self.checked(q, action).await?;
            let change = serde_json::to_string(&rule).map_err(unavailable)?;
            let confirmation = ConfirmationConsume {
                session: self.auth.session_token,
                method: action,
                token: &q.confirmation_id,
                target: &rule.id,
                change: &change,
                revision: i64::from(rule.revision),
            };
            self.store
                .consume_sensitive_write(SensitiveWrite {
                    clock: self.state.clock.as_ref(),
                    confirmation: Some(confirmation),
                    audit: Some(audit),
                })
                .await?;
            let event = if rule.id.is_empty() {
                rule.id = random_hex(16)?;
                "created"
            } else if action == ENABLE {
                if rule.enabled { "enabled" } else { "disabled" }
            } else {
                "edited"
            };
            rule.revision = rule.revision.checked_add(1).ok_or_else(conflict)?;
            persist(
                &rule,
                self.auth.operator_user_id,
                self.state.now().unix_timestamp(),
                event,
            )
            .await?;
            self.store.append_audit(&audit.event).await?;
            Ok(AlertResult {
                rule: Some(rule),
                ..AlertResult::default()
            })
        })
        .await
        .map_err(|e| recover_api_error(&e))
    }
}

fn definition(row: &AnyRow) -> Result<AlertRule, ApiError> {
    let text: String = row.try_get("definition").map_err(unavailable)?;
    serde_json::from_str(&text).map_err(unavailable)
}

fn rule_row(row: &AnyRow) -> Result<AlertRule, ApiError> {
    let mut rule = definition(row)?;
    let last: i64 = row.try_get("last_window").map_err(unavailable)?;
    if last > 0 {
        rule.evaluated_at = instant(last)?;
        rule.last_value = row.try_get("last_value").map_err(unavailable)?;
        let firing: bool = row.try_get("firing").map_err(unavailable)?;
        let observation: String = row.try_get("observation").map_err(unavailable)?;
        rule.state = if firing {
            "firing".to_owned()
        } else {
            observation
        };
    }
    Ok(rule)
}

fn event_row(row: &AnyRow) -> Result<AlertEvent, ApiError> {
    Ok(AlertEvent {
        id: row.try_get("event_id").map_err(unavailable)?,
        rule_id: row.try_get("rule_id").map_err(unavailable)?,
        name: row.try_get("name").map_err(unavailable)?,
        at: instant(row.try_get("occurred_at").map_err(unavailable)?)?,
        state: row.try_get("state").map_err(unavailable)?,
        value: row.try_get("value").map_err(unavailable)?,
        detail: row.try_get("detail").map_err(unavailable)?,
        delivery: row.try_get("delivery").map_err(unavailable)?,
    })
}

async fn persist(rule: &AlertRule, actor: &str, now: i64, event: &str) -> Result<(), ApiError> {
    let text = serde_json::to_string(rule).map_err(unavailable)?;
    let group = source(rule);
    let revision = i64::from(rule.revision);
    let previous = revision - 1;
    let affected = if previous == 0 {
        db::query!(
            "INSERT INTO \
             observability_alert_rules(id,name,source,definition,enabled,revision,operator_id,\
             updated_at)
            VALUES ({rule.id},{rule.name},{group},{text},false,{revision},{actor},{now})"
        )
        .insert()
        .await
        .map_err(unavailable)?;
        1
    } else {
        db::query!(
            "UPDATE observability_alert_rules SET \
             definition={text},revision={revision},enabled={rule.enabled},
            name={rule.name},source={group},operator_id={actor},updated_at={now}
            WHERE id={rule.id} AND revision={previous}"
        )
        .update()
        .await
        .map_err(unavailable)?
    };
    if affected != 1 {
        return Err(conflict());
    }
    // Revision changes revoke existing leases; the old revision cannot emit a recovery.
    db::query!(
        "INSERT INTO observability_alert_state(rule_id,revision) VALUES ({rule.id},{revision})
        ON CONFLICT(rule_id) DO UPDATE SET revision=excluded.revision, \
         last_window=0,last_value=NULL,
        firing=false,streak=0,observation='unknown',lease_id='',lease_until=0"
    )
    .insert()
    .await
    .map_err(unavailable)?;
    let detail = match event {
        "created" => "新建规则，默认停用",
        "edited" => "旧修订已终止，新修订默认停用",
        "enabled" => "已启用，等待完整窗口",
        _ => "人工停用，未自动恢复",
    };
    record(rule, now, 0, event, None, detail, false).await
}

async fn record(
    rule: &AlertRule,
    now: i64,
    window: i64,
    event: &str,
    value: Option<f64>,
    detail: &str,
    delivery_enabled: bool,
) -> Result<(), ApiError> {
    let delivery = if delivery_enabled && matches!(event, "triggered" | "recovered") {
        "pending"
    } else {
        "disabled"
    };
    let revision = i64::from(rule.revision);
    let group = source(rule);
    db::query!(
        "INSERT INTO \
         observability_alert_events(rule_id,source,name,revision,window_end,occurred_at,value,\
         state,detail,delivery)
        VALUES \
         ({rule.id},{group},{rule.name},{revision},{window},{now},{value},{event},{detail},\
         {delivery})"
    )
    .insert()
    .await
    .map_err(unavailable)?;
    Ok(())
}

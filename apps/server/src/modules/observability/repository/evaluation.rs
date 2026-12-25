//! Short PostgreSQL leases. No database transaction remains open during a Traceway request.

use laravel::db;
use time::OffsetDateTime;

use super::{definition, record};
use crate::{
    domain::ApiError,
    modules::observability::alerts::{Observation, State},
    proto::admin::v1::AlertRule,
    shared::random::random_hex,
    sql_store::{recover_api_error, unavailable},
};

pub(in crate::modules::observability) struct Lease {
    pub(in crate::modules::observability) rule: AlertRule,
    id: String,
    window: i64,
}

pub(in crate::modules::observability) async fn claim(
    end: OffsetDateTime,
) -> Result<Option<Lease>, ApiError> {
    let id = random_hex(16)?;
    let window = end.unix_timestamp();
    let row = db::query!(
        "WITH next_rule AS (
        SELECT s.rule_id,r.definition FROM observability_alert_state s
        JOIN observability_alert_rules r ON s.rule_id=r.id AND s.revision=r.revision
        WHERE r.enabled AND s.last_window<{window} AND s.lease_until<=floor(extract(epoch FROM \
         clock_timestamp()))::bigint
        ORDER BY s.last_window,s.rule_id FOR UPDATE OF s SKIP LOCKED LIMIT 1)
        UPDATE observability_alert_state s SET lease_id={id},lease_until=floor(extract(epoch FROM \
         clock_timestamp()))::bigint+15
        FROM next_rule n WHERE s.rule_id=n.rule_id RETURNING n.definition"
    )
    .use_write_connection()
    .select_one()
    .await
    .map_err(unavailable)?;
    row.map(|r| {
        Ok(Lease {
            rule: definition(&r)?,
            id,
            window,
        })
    })
    .transpose()
}

pub(in crate::modules::observability) async fn finish(
    lease: &Lease,
    observation: Observation,
    value: Option<f64>,
    delivery_enabled: bool,
) -> Result<(), ApiError> {
    let revision = i64::from(lease.rule.revision);
    let window = lease.window;
    db::transaction(async |_tx| {
        // The rule lock precedes the state lock, as it does for manual edits.
        let Some(row) = db::query!(
            "SELECT s.last_window,s.streak,s.firing,
            floor(extract(epoch FROM clock_timestamp()))::bigint AS observed
            FROM observability_alert_rules r JOIN observability_alert_state s ON r.id=s.rule_id
            WHERE r.id={lease.rule.id} AND r.enabled AND r.revision={revision}
              AND s.revision={revision} AND s.lease_id={lease.id} AND s.last_window<{window}
              AND s.lease_until>floor(extract(epoch FROM clock_timestamp()))::bigint
            FOR UPDATE OF r,s"
        )
        .use_write_connection()
        .select_one()
        .await
        .map_err(unavailable)?
        else {
            return Ok(());
        };
        let mut state = State {
            firing: row.try_get("firing").map_err(unavailable)?,
            streak: row.try_get("streak").map_err(unavailable)?,
        };
        let last: i64 = row.try_get("last_window").map_err(unavailable)?;
        let event = state.advance(
            observation,
            window.checked_sub(last) == Some(60),
            i32::try_from(lease.rule.trigger_windows).map_err(unavailable)?,
            i32::try_from(lease.rule.recovery_windows).map_err(unavailable)?,
        );
        let status = observation.wire();
        db::query!(
            "UPDATE observability_alert_state SET \
             last_window={window},last_value={value},firing={state.firing},
             streak={state.streak},observation={status},lease_id='',lease_until=0 WHERE \
             rule_id={lease.rule.id}"
        )
        .update()
        .await
        .map_err(unavailable)?;
        if let Some(change) = event {
            let note = if state.firing {
                "连续越限触发"
            } else {
                "连续正常恢复"
            };
            record(
                &lease.rule,
                row.try_get("observed").map_err(unavailable)?,
                window,
                change,
                value,
                note,
                delivery_enabled,
            )
            .await?;
        }
        Ok(())
    })
    .await
    .map_err(|e| recover_api_error(&e))
}

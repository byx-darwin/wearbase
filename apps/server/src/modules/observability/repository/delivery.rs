//! Durable, per-rule FIFO for clients that negotiated threshold notifications.
//! A lease is also the acknowledgement generation. A delayed reply from an old
//! connection cannot complete a later attempt for the same event.

use laravel::db;
use serde_json::{Value, json};

pub(crate) async fn next_delivery() -> laravel::Result<Option<Value>> {
    let Some(row) = db::query!(
        "WITH due AS (
            SELECT q.id FROM observability_alert_events q
            WHERE q.delivery IN ('pending','retrying') AND q.retry_at <= statement_timestamp()
            AND NOT EXISTS (
                SELECT 1 FROM observability_alert_events previous
                WHERE previous.rule_id=q.rule_id AND previous.id<q.id
                  AND previous.delivery IN ('pending','retrying')
            )
            ORDER BY q.retry_at,q.id LIMIT 1 FOR UPDATE OF q SKIP LOCKED
        )
        UPDATE observability_alert_events q SET
            retry_at=statement_timestamp()+interval '30 seconds',
            attempt=q.attempt+1,
            possible_duplicate=q.possible_duplicate OR q.inflight,
            delivery=CASE WHEN q.inflight THEN 'retrying' ELSE q.delivery END,
            inflight=true
        FROM due WHERE q.id=due.id
        RETURNING q.id::text AS event_id,q.attempt,q.rule_id,q.state,q.possible_duplicate,
                  CASE WHEN q.source IN ('postgres','redis') THEN q.source ELSE 'http' END AS \
         origin"
    )
    .use_write_connection()
    .select_one()
    .await?
    else {
        return Ok(None);
    };
    // Never send user-defined names, values, context, or upstream payloads.
    Ok(Some(json!({
        "kind": "threshold_notification",
        "id": row.try_get::<String>("event_id")?,
        "revision": row.try_get::<i64>("attempt")?,
        "rule": row.try_get::<String>("rule_id")?,
        "status": row.try_get::<String>("state")?,
        "source": row.try_get::<String>("origin")?,
        "possible_duplicate": row.try_get::<bool>("possible_duplicate")?
    })))
}

pub(crate) async fn finish_delivery(id: &str, revision: i64, failed: bool) -> laravel::Result<()> {
    let key = id.parse::<i64>().unwrap_or_default();
    let status = if failed { "retrying" } else { "delivered" };
    db::query!(
        "UPDATE observability_alert_events SET delivery={status},inflight=false,
            retry_at=statement_timestamp()+interval '1 second' * \
         LEAST(300,power(2,LEAST(attempt,9)))
         WHERE id={key} AND attempt={revision} AND inflight AND delivery IN ('pending','retrying')"
    )
    .update()
    .await?;
    Ok(())
}

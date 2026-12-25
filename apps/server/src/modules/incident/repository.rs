//! `PostgreSQL` is authoritative for leases and receipts, including across reconnects.

mod capture;
pub(crate) mod monitor;
mod ops_admin;

use std::time::Duration;

use anyhow::{Result, ensure};
pub(crate) use capture::Capture;
use laravel::db::{self, AnyRow};
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use super::agent::Frame;

fn unavailable(_: laravel::Error) -> anyhow::Error {
    anyhow::anyhow!("incident store unavailable")
}

fn now() -> i64 {
    time::OffsetDateTime::now_utc().unix_timestamp()
}

pub(crate) fn valid_id(value: &str) -> bool {
    value.len() == 32
        && value
            .bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
}

fn valid_commit(value: &str) -> bool {
    matches!(value.len(), 40 | 64) && value.bytes().all(|b| b.is_ascii_hexdigit())
}

pub(crate) fn matches_deployment(version: &str, base: &str) -> bool {
    valid_commit(base) && base.eq_ignore_ascii_case(version)
}

fn text(row: &AnyRow, key: &str) -> Result<String> {
    row.try_get::<String>(key).map_err(unavailable)
}

// The last agent can disconnect after claiming its final attempt. The listener
// must still finish that lease and notify the local DSH plugin without another claim.
async fn sweep_leases(app: laravel::Application) {
    let mut tick = tokio::time::interval(Duration::from_secs(5));
    tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    loop {
        tick.tick().await;
        match tokio::time::timeout(Duration::from_secs(4), app.scope(expire_leases)).await {
            Ok(Ok(())) => {}
            Ok(Err(_)) => {
                tracing::warn!(name: "wearbase.incident.cleanup.failed", "incident lease cleanup failed");
            }
            Err(_) => {
                tracing::warn!(name: "wearbase.incident.cleanup.timeout", "incident lease cleanup timed out");
            }
        }
    }
}

async fn expire_leases() -> Result<()> {
    let now = now();
    db::query!(
        "WITH expired AS (
            SELECT id FROM wearbase_incidents
            WHERE status IN ('diagnosing','validating') AND attempts>=3 AND lease_until<={now}
            ORDER BY lease_until,id LIMIT 128 FOR UPDATE SKIP LOCKED
        )
        UPDATE wearbase_incidents i SET status='failed', report='lease_expired',
        revision=revision+1, notify_pending=true, updated_at={now}, lease_until=0
        FROM expired WHERE i.id=expired.id"
    )
    .update()
    .await
    .map_err(unavailable)?;
    Ok(())
}

pub(crate) async fn claim() -> Result<Option<Value>> {
    let now = now();
    let mut random = [0; 16];
    getrandom::getrandom(&mut random).map_err(|_| anyhow::anyhow!("no event id"))?;
    let event = hex::encode(random);
    let until = now + 600;
    // Legacy approvals can lack a matching deployment. Decide under the row lock
    // so neither a lease nor a validating notification is published for them.
    let Some(row) = db::query!(
        "WITH candidate AS (
           SELECT id, CASE
             WHEN status NOT IN ('approved','validating') THEN 'diagnosing'
             WHEN length(base_commit) IN (40,64) AND base_commit !~ '[^0-9a-fA-F]'
               AND lower(version) = lower(base_commit) THEN 'validating'
             ELSE 'failed' END AS next_status
           FROM wearbase_incidents
           WHERE status IN ('pending','approved','diagnosing','validating')
             AND next_attempt<={now} AND lease_until<={now} AND attempts<3
           ORDER BY created_at,id LIMIT 1 FOR UPDATE SKIP LOCKED
         )
         UPDATE wearbase_incidents i SET
            status=c.next_status,
            report=CASE WHEN c.next_status='failed' THEN 'base_changed' ELSE i.report END,
            lease_until=CASE WHEN c.next_status='failed' THEN 0 ELSE {until} END,
            attempts=attempts+CASE WHEN c.next_status='failed' THEN 0 ELSE 1 END,
            event_id=CASE WHEN c.next_status='failed' THEN '' ELSE {event} END,
            acknowledged=false, receipt_digest='',
            revision=revision+1, updated_at={now}, notify_pending=true
         FROM candidate c WHERE i.id=c.id RETURNING i.*"
    )
    .use_write_connection()
    .select_one()
    .await
    .map_err(unavailable)?
    else {
        return Ok(None);
    };
    let status = text(&row, "status")?;
    if status == "failed" {
        return Ok(None);
    }
    let mut payload = json!({"incident_id":text(&row,"id")?,"category":text(&row,"category")?,
        "summary":text(&row,"summary")?,"request_id":text(&row,"request_id")?,
        "version":text(&row,"version")?,"occurrences":row.try_get::<i64>("occurrences").map_err(unavailable)?});
    let kind = if status == "validating" {
        for field in ["base_commit", "patch", "patch_sha256"] {
            payload
                .as_object_mut()
                .ok_or_else(|| anyhow::anyhow!("invalid payload"))?
                .insert(field.into(), Value::String(text(&row, field)?));
        }
        "wearbase.validate"
    } else {
        "wearbase.incident"
    };
    let message = json!({"kind":"event","event_id":event,"event":{
        "event_id":event,"source":"wearbase","event_type":kind,"reply_required":true,
        "payload_json":payload.to_string()}});
    ensure!(message.to_string().len() <= 16 * 1024, "event too large");
    Ok(Some(message))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct AnalysisResult {
    diagnosis: String,
    #[serde(default)]
    base_commit: String,
    #[serde(default)]
    patch: String,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Prepared {
    report: String,
    mr_title: String,
    mr_body: String,
}

fn bounded(s: &str, size: usize) -> bool {
    !s.trim().is_empty() && s.len() <= size && !s.contains('\0')
}

async fn finish(id: &str, hash: &str, result: &str) -> Result<bool> {
    let now = now();
    if let Ok(AnalysisResult {
        diagnosis,
        base_commit,
        patch,
    }) = serde_json::from_str(result)
    {
        ensure!(bounded(&diagnosis, 4096), "invalid diagnosis");
        let (status, digest) = if patch.is_empty() {
            ("diagnosed", String::new())
        } else {
            ensure!(
                bounded(&patch, 8192)
                    && patch.starts_with("diff --git ")
                    && serde_json::to_string(&serde_json::to_string(&patch)?)?.len() < 14000,
                "invalid patch"
            );
            ("awaiting_review", hex::encode(Sha256::digest(&patch)))
        };
        ensure!(
            (patch.is_empty() && base_commit.is_empty()) || valid_commit(&base_commit),
            "invalid base"
        );
        // Keep diagnosis-only results from older agents without attributing them
        // to an unrelated local checkout.
        return Ok(db::query!(
            "UPDATE wearbase_incidents SET
            report='', status={status}, diagnosis={diagnosis}, patch={patch}, base_commit=CASE \
             WHEN lower(version)=lower({base_commit}) THEN {base_commit} ELSE '' END,
            patch_sha256={digest}, receipt_digest={hash}, lease_until=0, updated_at={now},
            revision=revision+1, notify_pending=true
            WHERE event_id={id} AND status='diagnosing' AND acknowledged AND lease_until>{now}
              AND ({patch} = '' OR lower(version) = lower({base_commit}))"
        )
        .update()
        .await
        .map_err(unavailable)?
            == 1);
    }
    let Prepared {
        report,
        mr_title,
        mr_body,
    } = serde_json::from_str(result)?;
    ensure!(
        bounded(&report, 4096) && bounded(&mr_title, 180) && bounded(&mr_body, 4096),
        "invalid MR"
    );
    Ok(db::query!(
        "UPDATE wearbase_incidents SET status='prepared', report={report},
        mr_title={mr_title},mr_body={mr_body},receipt_digest={hash},lease_until=0, \
         updated_at={now},
        revision=revision+1,notify_pending=true
        WHERE event_id={id} AND status='validating' AND acknowledged AND lease_until>{now}"
    )
    .update()
    .await
    .map_err(unavailable)?
        == 1)
}

/// Accept only a current lease or the exact same completion frame. Never trust failure text.
pub(crate) async fn receive(id: &str, raw: &str) -> Result<bool> {
    let now = now();
    let hash = hex::encode(Sha256::digest(raw));
    let changed = match serde_json::from_str::<Frame>(raw)? {
        Frame::Ack { event_id } if event_id == id => {
            ensure!(db::query!("UPDATE wearbase_incidents SET acknowledged=true
                WHERE event_id={id} AND status IN ('diagnosing','validating') AND lease_until>{now}")
                .update().await.map_err(unavailable)?==1,"invalid ack");
            return Ok(false);
        }
        Frame::Result {
            event_id,
            result_json,
        } if event_id == id => finish(id, &hash, &result_json).await?,
        Frame::Failed {
            event_id,
            retryable,
            error_message,
        } if event_id == id && bounded(&error_message, 512) => {
            let reason = match error_message.as_str() {
                code @ ("invalid_event"
                | "base_changed"
                | "invalid_patch"
                | "invalid_output"
                | "busy"
                | "unsafe_state"
                | "unapproved_patch"
                | "verification_unavailable"
                | "verification_failed"
                | "task_unavailable") => code,
                _ => "",
            };
            let next = now + 15;
            db::query!(
                "UPDATE wearbase_incidents SET
                status=CASE WHEN attempts>=3 OR NOT {retryable} THEN 'failed'
                    WHEN status='validating' THEN 'approved' ELSE 'pending' END,
                receipt_digest={hash}, lease_until=0, next_attempt={next},updated_at={now},
                report=CASE WHEN {reason}<>'' THEN {reason} WHEN status='validating' THEN \
                 'validation_failed' ELSE 'diagnosis_failed' END,
                revision=revision+1,notify_pending=true
                WHERE event_id={id} AND status IN ('diagnosing','validating') AND acknowledged AND \
                 lease_until>{now}"
            )
            .update()
            .await
            .map_err(unavailable)?
                == 1
        }
        _ => anyhow::bail!("invalid receipt"),
    };
    ensure!(
        changed
            || db::query!(
                "SELECT id FROM wearbase_incidents WHERE event_id={id} AND receipt_digest={hash}"
            )
            .use_write_connection()
            .select_one()
            .await
            .map_err(unavailable)?
            .is_some(),
        "stale receipt"
    );
    Ok(true)
}

/// One outstanding revision per notifier. Never send free text or diagnostic data.
pub(crate) async fn next_notification() -> Result<Option<Value>> {
    let Some(row) = db::query!(
        "SELECT id,revision,category,status,occurrences FROM wearbase_incident_notifications q
         WHERE retry_at <= statement_timestamp()
           AND NOT EXISTS (SELECT 1 FROM wearbase_incident_notifications earlier
                           WHERE earlier.id=q.id AND earlier.revision<q.revision)
         ORDER BY incident_created_at,id,revision LIMIT 1"
    )
    .use_write_connection()
    .select_one()
    .await
    .map_err(unavailable)?
    else {
        return Ok(None);
    };
    Ok(Some(json!({
        "kind":"notification", "id":text(&row,"id")?,
        "category":text(&row,"category")?, "status":text(&row,"status")?,
        "revision":row.try_get::<i64>("revision").map_err(unavailable)?,
        "occurrences":row.try_get::<i64>("occurrences").map_err(unavailable)?
    })))
}

pub(crate) async fn notification_status() -> Result<Value> {
    let row = db::query!(
        "SELECT count(*) AS pending, COALESCE(max(failures),0) AS failures,
            GREATEST(0, floor(extract(epoch FROM statement_timestamp()-min(queued_at))))::bigint \
         AS age
         FROM wearbase_incident_notifications"
    )
    .use_write_connection()
    .select_one()
    .await
    .map_err(unavailable)?
    .ok_or_else(|| anyhow::anyhow!("missing notification counts"))?;
    Ok(json!({
        "kind":"notification_status",
        "pending":row.try_get::<i64>("pending").map_err(unavailable)?,
        "oldestSeconds":row.try_get::<i64>("age").map_err(unavailable)?,
        "maxFailures":row.try_get::<i64>("failures").map_err(unavailable)?
    }))
}

pub(crate) async fn defer_notification(id: &str, revision: i64) -> Result<()> {
    // Delay only this incident. The oldest revision remains its ordering barrier.
    db::query!(
        "UPDATE wearbase_incident_notifications SET failures=failures+1,
            retry_at=statement_timestamp()+interval '1 second' * \
         LEAST(300,5*power(2,LEAST(failures,6)))
         WHERE id={id} AND revision={revision}"
    )
    .update()
    .await
    .map_err(unavailable)?;
    Ok(())
}

pub(crate) async fn delivered(id: &str, revision: i64) -> Result<()> {
    // Only the last revision clears the incident's pending flag. A concurrent
    // transition advances revision and leaves its own snapshot in the queue.
    db::query!(
        "WITH delivered AS (
            DELETE FROM wearbase_incident_notifications
            WHERE id={id} AND revision={revision} RETURNING id,revision
         )
         UPDATE wearbase_incidents i SET notify_pending=FALSE
         FROM delivered d WHERE i.id=d.id AND i.revision=d.revision AND i.notify_pending"
    )
    .update()
    .await
    .map_err(unavailable)?;
    Ok(())
}

//! Fixed-schema local monitor ingress.

use anyhow::{Result, ensure};
use laravel::db;
use serde::Deserialize;
use serde_json::{Value, json};
use time::{OffsetDateTime, format_description::well_known::Rfc3339};

use super::{bounded, now, unavailable, valid_id};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Ingest {
    event_id: String,
    category: String,
    summary: String,
    observed_at: Option<i64>,
    version: Option<String>,
}

// Old SQLite queues carried the observation time only in the UTC summary.
fn legacy_time(summary: &str) -> Option<i64> {
    let (prefix, hour) = summary.strip_suffix(" UTC")?.rsplit_once(' ')?;
    let (_, date) = prefix.rsplit_once(' ')?;
    OffsetDateTime::parse(&format!("{date}T{hour}Z"), &Rfc3339)
        .ok()
        .map(OffsetDateTime::unix_timestamp)
}

pub(crate) struct Operation {
    id: String,
    category: String,
    summary: String,
    observed_at: i64,
    version: String,
}

impl Operation {
    pub(crate) fn parse(path: &str, body: &[u8]) -> Result<Self> {
        ensure!(body.len() <= 2048, "body too large");
        ensure!(path == "/api/v1/monitor/ingest", "unknown operation");
        let Ingest {
            event_id,
            category,
            summary,
            observed_at,
            version,
        } = serde_json::from_slice(body)?;
        let received = now();
        let observed_at = observed_at
            .or_else(|| legacy_time(&summary))
            .unwrap_or(received);
        let version = version.unwrap_or_else(|| "unknown".to_owned());
        ensure!(
            valid_id(&event_id)
                && (1..=received + 300).contains(&observed_at)
                && bounded(&version, 256)
                && version
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"._+-".contains(&b))
                && matches!(
                    category.as_str(),
                    "server.crash"
                        | "server.down"
                        | "server.recovered"
                        | "server.restart"
                        | "resource.cpu"
                        | "resource.memory"
                        | "resource.disk"
                        | "resource.recovered"
                        | "redis.down"
                        | "redis.recovered"
                        | "postgres.down"
                        | "postgres.recovered"
                )
                && bounded(&summary, 256)
                && !summary.chars().any(char::is_control),
            "invalid incident"
        );
        Ok(Self {
            id: event_id,
            category,
            summary,
            observed_at,
            version,
        })
    }

    pub(crate) async fn execute(self) -> Result<Value> {
        let Self {
            id,
            category,
            summary,
            observed_at,
            version,
        } = self;
        db::query!(
            "INSERT INTO wearbase_incidents
                    (id,category,summary,version,created_at,updated_at)
                    VALUES ({id},{category},{summary},{version},{observed_at},{observed_at})
                    ON CONFLICT(id) DO NOTHING"
        )
        .insert()
        .await
        .map_err(unavailable)?;
        Ok(json!({"ok":true}))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_should_restore_old_queue_observation_time_without_guessing_version() -> Result<()> {
        let event = json!({"event_id":"a".repeat(32),"category":"server.down",
            "summary":"服务不可用 2023-11-14 22:13:20 UTC"});
        let op = Operation::parse("/api/v1/monitor/ingest", event.to_string().as_bytes())?;
        assert!(
            matches!(op, Operation { observed_at: 1_700_000_000, version, .. } if version == "unknown")
        );
        Ok(())
    }

    #[test]
    fn test_should_accept_sample_metadata_and_reject_invalid_values() {
        let path = "/api/v1/monitor/ingest";
        let event = |at: Value, version: &str| {
            json!({"event_id":"a".repeat(32),"category":"server.down",
            "summary":"offline","version":version,"observed_at":at})
            .to_string()
        };
        assert!(
            Operation::parse(path, event(json!(1_700_000_000), "v1.2.0+abc").as_bytes()).is_ok()
        );
        for invalid in [json!(-1), json!(i64::MAX), json!("yesterday")] {
            assert!(Operation::parse(path, event(invalid, "v1").as_bytes()).is_err());
        }
        for invalid in ["", "bad version", "v1\n", "/tmp/path"] {
            assert!(
                Operation::parse(path, event(json!(1_700_000_000), invalid).as_bytes()).is_err()
            );
        }
    }
}

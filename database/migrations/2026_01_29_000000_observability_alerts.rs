//! Threshold rules and their evaluation history are separate from diagnosis tasks.

use laravel::db::AnyTransaction;

/// # Errors
/// Returns the database error if the alert tables cannot be created.
pub async fn migrate(tx: &mut AnyTransaction<'_>) -> laravel::Result<()> {
    for sql in [
        "CREATE TABLE observability_alert_rules (
            id text PRIMARY KEY CHECK (id ~ '^[0-9a-f]{32}$'),
            name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 64),
            source text NOT NULL CHECK (source IN \
         ('dashboard','metrics','endpoint','postgres','redis')),
            definition text NOT NULL,
            enabled boolean NOT NULL DEFAULT false,
            revision bigint NOT NULL CHECK (revision BETWEEN 1 AND 4294967295),
            operator_id text NOT NULL, updated_at bigint NOT NULL,
            UNIQUE (source, name), UNIQUE (id, revision))",
        "CREATE INDEX alert_rules_page ON observability_alert_rules (updated_at DESC,id DESC)",
        "CREATE TABLE observability_alert_state (
            rule_id text PRIMARY KEY, revision bigint NOT NULL,
            FOREIGN KEY (rule_id,revision) REFERENCES observability_alert_rules(id,revision)
                ON UPDATE CASCADE,
            last_window bigint NOT NULL DEFAULT 0, last_value double precision,
            firing boolean NOT NULL DEFAULT false,
            streak integer NOT NULL DEFAULT 0 CHECK (streak BETWEEN 0 AND 60),
            observation text NOT NULL DEFAULT 'unknown'
                CHECK (observation IN ('normal','exceeded','unknown','insufficient')),
            lease_id text NOT NULL DEFAULT '', lease_until bigint NOT NULL DEFAULT 0)",
        "CREATE INDEX alert_state_due ON observability_alert_state \
         (last_window,lease_until,rule_id)",
        "CREATE TABLE observability_alert_events (
            id bigserial PRIMARY KEY, rule_id text NOT NULL REFERENCES \
         observability_alert_rules(id),
            source text NOT NULL, name text NOT NULL, revision bigint NOT NULL,
            window_end bigint NOT NULL, occurred_at bigint NOT NULL, value double precision,
            state text NOT NULL CHECK (state IN \
         ('created','edited','enabled','disabled','triggered','recovered')),
            detail text NOT NULL, delivery text NOT NULL DEFAULT 'disabled'
                CHECK (delivery IN ('disabled','pending','retrying','delivered')),
            retry_at timestamptz NOT NULL DEFAULT statement_timestamp(),
            attempt bigint NOT NULL DEFAULT 0 CHECK (attempt >= 0),
            inflight boolean NOT NULL DEFAULT false,
            possible_duplicate boolean NOT NULL DEFAULT false,
            CHECK (delivery='disabled' OR state IN ('triggered','recovered')),
            CHECK (NOT inflight OR delivery IN ('pending','retrying')),
            UNIQUE (rule_id,revision,window_end,state))",
        "CREATE INDEX alert_events_due ON observability_alert_events (retry_at,id)
            WHERE delivery IN ('pending','retrying')",
        "CREATE INDEX alert_events_barrier ON observability_alert_events (rule_id,id)
            WHERE delivery IN ('pending','retrying')",
        "CREATE INDEX alert_events_page ON observability_alert_events (occurred_at DESC,id DESC)",
    ] {
        tx.query(sql).statement().await?;
    }
    Ok(())
}

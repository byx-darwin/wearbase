//! Keep one redacted notification per incident revision until its own acknowledgement.

use laravel::db::AnyTransaction;

/// # Errors
/// Returns the database error if the queue or its initial backlog cannot be created.
pub async fn migrate(tx: &mut AnyTransaction<'_>) -> laravel::Result<()> {
    for statement in [
        // Exclude concurrent writes across the trigger installation and the legacy snapshot.
        "LOCK TABLE wearbase_incidents IN SHARE ROW EXCLUSIVE MODE",
        "CREATE TABLE wearbase_incident_notifications (
            id text NOT NULL REFERENCES wearbase_incidents(id) ON DELETE CASCADE,
            revision bigint NOT NULL,
            category text NOT NULL,
            status text NOT NULL,
            occurrences bigint NOT NULL,
            incident_created_at bigint NOT NULL,
            PRIMARY KEY (id, revision))",
        "CREATE INDEX incident_notification_delivery
            ON wearbase_incident_notifications (incident_created_at, id, revision)",
        // Capture every writer, including HTTP, monitor, lease expiry and human review.
        // Heartbeats, occurrence deduplication and acknowledgements do not advance revision.
        "CREATE FUNCTION enqueue_incident_notification() RETURNS trigger
         LANGUAGE plpgsql AS $$
         BEGIN
            IF TG_OP = 'INSERT' OR NEW.revision <> OLD.revision THEN
                INSERT INTO wearbase_incident_notifications
                    (id, revision, category, status, occurrences, incident_created_at)
                VALUES (NEW.id, NEW.revision, NEW.category, NEW.status, NEW.occurrences, NEW.created_at);
            END IF;
            RETURN NEW;
         END;
         $$",
        "CREATE TRIGGER queue_incident_notification
            AFTER INSERT OR UPDATE OF revision ON wearbase_incidents
            FOR EACH ROW WHEN (NEW.notify_pending)
            EXECUTE FUNCTION enqueue_incident_notification()",
        // Earlier schemas retained only the latest state. Never synthesize prior revisions.
        "INSERT INTO wearbase_incident_notifications
            (id, revision, category, status, occurrences, incident_created_at)
         SELECT id, revision, category, status, occurrences, created_at
         FROM wearbase_incidents WHERE notify_pending",
    ] {
        tx.query(statement).statement().await?;
    }
    Ok(())
}

//! Stores transactional local test reservations without recipient or code plaintext.

use laravel::db::AnyTransaction;

/// Creates the bounded and expiring challenge store.
///
/// # Errors
///
/// Returns a database error if the table or expiry index cannot be created.
pub async fn migrate(tx: &mut AnyTransaction<'_>) -> laravel::Result<()> {
    for statement in [
        "CREATE TABLE admin_sms_scene_challenges (
            id varchar(32) UNIQUE NOT NULL,
            scene_id varchar(32) NOT NULL REFERENCES admin_sms_scenes(id),
            target_digest varchar(64) NOT NULL,
            session_id text NOT NULL,
            code_digest varchar(64) NOT NULL,
            expires_at bigint NOT NULL,
            resend_at bigint NOT NULL,
            attempts integer NOT NULL CHECK (attempts BETWEEN 0 AND 10),
            delivered boolean NOT NULL,
            PRIMARY KEY (scene_id, target_digest))",
        "CREATE INDEX admin_sms_scene_challenges_resend ON admin_sms_scene_challenges (resend_at)",
    ] {
        tx.query(statement).statement().await?;
    }
    Ok(())
}

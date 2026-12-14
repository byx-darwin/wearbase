//! Adds revisioned personal quotas to existing `WearBase` users.

use laravel::db::AnyTransaction;

/// Creates one personal rule per user. A cleared rule keeps its revision.
pub async fn migrate(tx: &mut AnyTransaction<'_>) -> laravel::Result<()> {
    tx.query(
        "CREATE TABLE admin_personal_limits (\
            user_id varchar(255) PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE, \
            revision bigint NOT NULL CHECK (revision >= 1), \
            max_requests integer, window_seconds integer, \
            CHECK ((max_requests IS NULL AND window_seconds IS NULL) OR \
                   (max_requests IS NOT NULL AND window_seconds IS NOT NULL AND \
                    max_requests BETWEEN 1 AND 1000000 AND window_seconds BETWEEN 1 AND 3600))\
         )",
    )
    .statement()
    .await?;
    Ok(())
}

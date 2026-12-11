//! Stores the revisioned default for admin endpoints that have no override.

use laravel::db::AnyTransaction;

/// Creates the singleton without pre-populating a deployment default.
pub async fn migrate(tx: &mut AnyTransaction<'_>) -> laravel::Result<()> {
    tx.query(
        "CREATE TABLE admin_default_limit (singleton boolean PRIMARY KEY CHECK (singleton), \
         revision bigint NOT NULL CHECK (revision >= 1), max_requests integer NOT NULL CHECK \
         (max_requests BETWEEN 1 AND 1000000), window_seconds integer NOT NULL CHECK \
         (window_seconds BETWEEN 1 AND 3600))",
    )
    .statement()
    .await?;
    Ok(())
}

//! Persists named buckets and storage locations independently of provider credentials.

use laravel::db::AnyTransaction;

/// Creates the storage catalog and its single revision row.
///
/// # Errors
///
/// Returns a database error if the catalog cannot be initialized.
pub async fn migrate(tx: &mut AnyTransaction<'_>) -> laravel::Result<()> {
    for statement in [
        "CREATE TABLE admin_storage_catalog (
             singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
             revision bigint NOT NULL DEFAULT 0 CHECK (revision >= 0))",
        "INSERT INTO admin_storage_catalog (singleton) VALUES (true)",
        "CREATE TABLE admin_storage_buckets (
             id varchar(32) PRIMARY KEY, provider integer NOT NULL CHECK (provider IN (1, 2)),
             name varchar(63) NOT NULL, region varchar(32) NOT NULL, UNIQUE (provider, name))",
        "CREATE TABLE admin_storage_locations (
             id varchar(32) PRIMARY KEY, name varchar(100) NOT NULL,
             bucket_id varchar(32) NOT NULL REFERENCES admin_storage_buckets(id),
             prefix varchar(512))",
        "CREATE INDEX admin_storage_locations_bucket_id ON admin_storage_locations (bucket_id)",
        "CREATE UNIQUE INDEX admin_storage_locations_name ON admin_storage_locations (lower(name))",
    ] {
        tx.query(statement).statement().await?;
    }
    Ok(())
}

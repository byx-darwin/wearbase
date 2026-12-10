//! Creates the `WearBase` v0.1 single-app admin schema.
//!
//! Opaque identifiers are text primary keys (the application layer generates
//! them), `subject` is the enterprise identity subject unique per user, and the
//! junction tables use composite primary keys so duplicate grants cannot be
//! inserted twice. Foreign-key constraints are deferred until the SQL store
//! integration slice; the unique constraints below already prevent duplicates.

use laravel::db::AnyTransaction;

/// Applies the v0.1 schema within a single transaction.
pub async fn migrate(tx: &mut AnyTransaction<'_>) -> laravel::Result<()> {
    tx.schema()
        .create("access_applications", |table| {
            table.string("id").primary();
            table.string("subject").index();
            table.string("display_name");
            table.string("status");
            table.string("role_id").nullable();
            table.text("note").nullable();
            table.big_integer("revision").default(1);
            table.timestamps();
        })
        .await?;

    // At most one PENDING application per subject. Rejected applications are not
    // constrained, so a subject may re-apply after rejection and receive a new
    // pending record. This index is the data-level guarantee behind the
    // idempotent `Apply`: concurrent submissions cannot create two pending rows.
    tx.query(
        "CREATE UNIQUE INDEX access_applications_one_pending_per_subject ON \
         access_applications (subject) WHERE status = 'PENDING'",
    )
    .statement()
    .await?;

    tx.schema()
        .create("users", |table| {
            table.string("id").primary();
            table.string("subject").unique();
            table.string("display_name");
            table.string("status");
            table.big_integer("revision").default(1);
            table.timestamps();
        })
        .await?;

    tx.schema()
        .create("roles", |table| {
            table.string("id").primary();
            table.string("name").unique();
            table.big_integer("revision").default(1);
            table.timestamps();
        })
        .await?;

    tx.schema()
        .create("permissions", |table| {
            table.string("code").primary();
            table.string("name");
        })
        .await?;

    tx.schema()
        .create("role_permissions", |table| {
            table.string("role_id").index();
            table.string("permission_code");
            table.primary(["role_id", "permission_code"]);
        })
        .await?;

    tx.schema()
        .create("user_roles", |table| {
            table.string("user_id").index();
            table.string("role_id");
            table.primary(["user_id", "role_id"]);
        })
        .await?;

    tx.schema()
        .create("totp_bindings", |table| {
            table.string("user_id").primary();
            table.text("secret");
            table.big_integer("last_step").nullable();
            table.timestamps();
        })
        .await?;

    // A login challenge is consumed exactly once: the unique challenge token is
    // the primary key, and the row is inserted inside the same transaction that
    // commits the binding/time-step update and the formal session. Concurrent
    // verifications of one challenge therefore serialise on this unique index
    // and only one can ever issue a session, even across instances.
    tx.schema()
        .create("totp_challenge_consumptions", |table| {
            table.string("challenge").primary();
            table.string("user_id").index();
            table.big_integer("consumed_at");
            table.timestamps();
        })
        .await?;

    // Formal sessions and single-use confirmation tokens are persisted so they
    // survive restarts; short-term login state (states, proofs, challenges) is
    // Redis-bound per the cross-module contract.
    tx.schema()
        .create("admin_sessions", |table| {
            table.string("token").primary();
            table.string("public_id");
            table.string("user_id").index();
            table.text("permissions");
            table.string("csrf_token");
            table.big_integer("expires_at");
            table.timestamps();
        })
        .await?;

    tx.schema()
        .create("admin_confirmations", |table| {
            table.string("token").primary();
            table.string("session").index();
            table.string("method");
            table.string("target");
            table.text("change");
            table.big_integer("revision");
            table.big_integer("expires_at");
            table.timestamps();
        })
        .await?;

    Ok(())
}

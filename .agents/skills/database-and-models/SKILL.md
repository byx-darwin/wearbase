---
name: database-and-models
description: "Review or change WearBase PostgreSQL persistence, query behavior, model relationships or schema migrations."
---

# Database, models, and migrations

Consult the relevant [resolved Laravel guide](../writing-laravel-rust-apps/SKILL.md#locate-documentation-for-the-resolved-version) only when framework behavior matters. Use `database.md` for connections, `queries.md` for SQL, `models.md` or `model-relationships.md` for model behavior and `migrations.md` or `schema.md` for schema changes.

- Verify `database-postgres` in the [server manifest](../../../apps/server/Cargo.toml) when changing driver behavior. Use [isolated PostgreSQL acceptance](../../../docs/agents/database.md) for real execution. Reading schema files does not require a database.
- Use typed queries and relationships. Preload data used in list queries, bind externally supplied values, allowlist sort fields, and add a unique tie-breaker to paginated ordering.
- `apps/server/src/app.rs` registers the workspace's `database/migrations/` directory. Use the server package at the workspace root for authorized migration work. Verify the target before running any migration. The server build watches the directory so new files are included on rebuild.
- Keep changes forward-only after a migration has run in a shared environment. Check PostgreSQL transactional behavior, locking and the upgrade path from the previous schema.
- Use framework migration helpers for framework-owned tables. WearBase registers the existing queue migration in `apps/server/database/queue-migrations/`.

Verify migrations and queries on disposable PostgreSQL. Test persisted behavior with real fixtures.

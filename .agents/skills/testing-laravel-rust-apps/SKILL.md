---
name: testing-laravel-rust-apps
description: Use when testing Laravel routes, validation, permissions, database effects, queued jobs, or the real Laravel + Volo HTTP connection.
---

# Testing Laravel for Rust applications

Read `testing.md` and the relevant subsystem guide from the [resolved Laravel documentation](../writing-laravel-rust-apps/SKILL.md#locate-documentation-for-the-resolved-version).

## Application behavior

- Where a test factory is available, use Laravel's in-process HTTP helpers. Cover applicable authentication and authorization failures, field errors, success responses, and observable database or dispatch effects.
- Use isolated database fixtures. Keep a named fake guard alive while making the request and asserting queued work, mail, events, or HTTP side effects.
- Test jobs, listeners, and scheduled actions directly. Use framework clock controls for time-sensitive behavior where the installed test API supports them.
- In WearBase, start with `apps/server/tests/application_routes.rs`. Build one isolated `Env` with the temporary app path, generated key, test drivers, and WearBase settings. Pass it to `wearbase_server::app::configure` and call `try_create()` for in-process HTTP tests. Use the isolated PostgreSQL harness in `apps/server/tests/pg_concurrency.py` for database tests.
- PostgreSQL and Redis tests require dedicated disposable instances. Follow the [database checks](../../../docs/agents/database.md) before any preflight, migration or replay.

## Real HTTP connection

From the workspace root, use the [candidate build and replay commands](../../../docs/agents/verification.md#服务端进程和数据库). Take the `wearbase-server` executable path from Cargo's build output, including when `CARGO_TARGET_DIR` is set. Pass that same path to each selected script.

```sh
(unset REDIS_URL && python3 apps/server/tests/smoke.py "$binary")
```

The smoke test covers routes, session cookies across connections, Volo launch modes, streaming, and in-flight HTTP requests during SIGTERM where available. For a Redis session check, supply a dedicated loopback Redis explicitly. Run `cargo test --locked --workspace --all-features` for the Rust suite.

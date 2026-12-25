---
name: writing-laravel-rust-apps
description: "Modify WearBase Laravel route registration, middleware, application assembly or the Volo HTTP adapter. Locate version-specific framework documentation when needed."
---

# Writing Laravel for Rust applications

## Locate documentation for the resolved version

1. Check the relevant features in [the server manifest](../../../apps/server/Cargo.toml) and the resolved `laravel-rust` version in [Cargo.lock](../../../Cargo.lock). Reuse a verified local guide for this version.
2. If the source location is unknown, use `cargo metadata --format-version 1 --locked --offline` when available. Select the server's resolved package and locate `docs/` beside its `manifest_path`. For host filtering, use the `host` value from `rustc -vV` with `--filter-platform`.
3. Consult the specific guide for the change. Use `documentation.md` as an index or the matching release on [docs.rs](https://docs.rs/crate/laravel-rust/) if sources are unavailable. If the lockfile is missing, verify the tracked baseline. Never generate a new lockfile during inspection or assume a version range identifies one release.

## Work with the WearBase server

- `apps/server/src/app.rs` assembles the Laravel application. `apps/server/src/main.rs` sets up the process and registers the Volo `serve` command from `console.rs`.
- Register routes in `apps/server/src/routes/` and locate the [owning module](../../../docs/architecture.md#业务模块). Place business JSON handlers under `modules/<owner>/handler.rs`. Keep common transport code in `http/handlers/` and route both protocols to the same use case. The `routing.api` group provides the `/api` prefix, `routing.web` runs Laravel's web session middleware, and the Protobuf routes use `routing.routes` with their full `/pb` paths.
- `apps/server/src/volo_adapter.rs` adapts the completed Laravel router to Volo. Keep connection metadata, body conversion, and streaming in the adapter. Keep routing, validation, and middleware with Laravel.
- Keep handlers resource-oriented. For audited admin writes, follow the [input skill](../validation-and-input/SKILL.md) and defer decoding to `audit::execute`. Extract shared work into its owning module when a route, job, or command also needs it.
- Check the server manifest and application configuration before using a database driver, guard, view engine, or frontend stack.
- When a local runtime check is needed, use an isolated environment and the workspace root. Use `cargo run --locked -p wearbase-server -- route:list` for routing or `cargo run --locked -p wearbase-server -- serve` for a local process. Check the target environment before starting.

For unresolved framework details select the corresponding `routing.md`, `handlers.md`, `middleware.md`, `requests.md`, `responses.md` or `configuration.md`. For behavior changes see [testing](../testing-laravel-rust-apps/SKILL.md).

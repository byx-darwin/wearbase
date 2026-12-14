---
name: writing-laravel-rust-apps
description: Use when adding or changing Laravel routes, handlers, middleware, configuration, or application wiring in a generated Laravel + Volo-HTTP server.
---

# Writing Laravel for Rust applications

## Initialize the workspace lockfile

New server and combined projects resolve dependencies for their selected features. From the workspace root, run `cargo generate-lockfile` if `Cargo.lock` is absent. Keep the generated lockfile in version control and use `--locked` for subsequent Cargo commands.

## Locate documentation for the resolved version

1. In the generated workspace, check `apps/server/Cargo.toml` for the Laravel version constraint and enabled features. Check `Cargo.lock` for the resolved version.
2. [Initialize the lockfile](#initialize-the-workspace-lockfile), then run `cargo metadata --format-version 1 --locked`. If host filtering is needed, pass the `host` value from `rustc -vV` to `--filter-platform`. Select the dependency named `laravel-rust` from `packages` and use the `docs/` sibling of its `manifest_path`.
3. Read `documentation.md` for the index and the exact guide for the change. If the lockfile or registry source is absent, use the exact version in the manifest when available and read that release's sources on [docs.rs](https://docs.rs/crate/laravel-rust/). Resolve the version before relying on a version-specific API.

## Work with the generated server

- `apps/server/src/app.rs` assembles the Laravel application. `apps/server/src/main.rs` sets up the process and registers the Volo `serve` command from `console.rs`.
- Register routes in `apps/server/src/routes/` and place handlers in `apps/server/src/http/handlers/`. The `routing.api` group provides the `/api` prefix, `routing.web` runs Laravel's web session middleware, and the Protobuf routes use `routing.routes` with their full `/pb` paths.
- `apps/server/src/volo_adapter.rs` adapts the completed Laravel router to Volo. Keep connection metadata, body conversion, and streaming in the adapter. Keep routing, validation, and middleware with Laravel.
- Keep handlers resource-oriented. For audited admin writes, follow the [input skill](../validation-and-input/SKILL.md) and defer decoding to `audit::execute`. Extract shared work into its owning module when a route, job, or command also needs it.
- Check the server manifest and application configuration before using a database driver, guard, view engine, or frontend stack.
- After [initializing the lockfile](#initialize-the-workspace-lockfile), run console commands from the workspace root with `cargo run --locked -p wearbase-server -- route:list`. Use `cargo run --locked -p wearbase-server -- serve` to start the HTTP server.

Read `routing.md`, `handlers.md`, `middleware.md`, `requests.md`, `responses.md`, and `configuration.md` for these interfaces. For changed behavior, see the [testing skill](../testing-laravel-rust-apps/SKILL.md) and the [input skill](../validation-and-input/SKILL.md).

---
name: upgrading-laravel-rust
description: "Plan, review or implement an explicit WearBase upgrade of laravel-rust, Volo or volo-http."
---

# Upgrading Laravel Rust and Volo

A version inquiry or upgrade review is read-only. Return the compatibility assessment and needed checks. Apply changes and run mutating commands only for an authorized upgrade.

1. Check `apps/server/Cargo.toml` and the committed workspace `Cargo.lock` for pins, overrides, features and resolved versions. If the lockfile is missing, identify the tracked baseline before proceeding. Never silently re-resolve the entire workspace.
2. Check target release notes, compatibility with the pinned toolchain and minimum supported Rust version, and security advisories. For an approved change update only relevant packages and preserve unrelated pins and features.
3. Read the target Laravel release's `docs/upgrade.md` using the [documentation locator](../writing-laravel-rust-apps/SKILL.md#locate-documentation-for-the-resolved-version), and read the matching [Volo release notes](https://github.com/cloudwego/volo/releases). For an approved upgrade apply applicable Laravel changes from older to newer versions. Check startup, route registration, HTTP bodies, middleware, and configuration defaults.
4. Verify affected examples, authentication and audit boundaries, JSON/PB responses and the Volo WebSocket handshake against the new APIs where relevant.
5. For an implementation run the [dependency checks](../../../docs/agents/verification.md), formatting, Clippy, tests, and the real HTTP smoke test. Run the workspace check with the declared minimum Rust version. Use the same dependency-checker version as CI when investigating advisory or license syntax differences.

Report actual resolved versions, changes affecting runtime configuration, and verification results.

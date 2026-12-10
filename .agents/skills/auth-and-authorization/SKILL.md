---
name: auth-and-authorization
description: Use when working on protected Laravel routes, login and logout, session or API guards, policies, tenant permissions, or authentication failures.
---

# Authentication and authorization

Read `authentication.md`, `authorization.md`, and `session.md` from the [resolved Laravel documentation](../writing-laravel-rust-apps/SKILL.md#locate-documentation-for-the-resolved-version).

- Check route groups in `apps/server/src/routes/`. WearBase admin login uses the cookie and request checks in the JSON and Protobuf handlers and the shared logic in `apps/server/src/service/auth.rs`. The `/session` example exercises Laravel's own web session middleware.
- If Web sessions are enabled, use the server's `key:generate` command for local setup and a persistent environment-managed `APP_KEY` on deployment. Keep credentials out of source, logs, and responses.
- Apply Laravel policies or gates to a specific resource. Use the authenticated identity from the configured guard. Scope the query and authorization to the current tenant when the resource is tenant-owned.
- Keep password hashes and remember tokens out of JSON or view data. Follow existing model and response types.
- Keep host validation, cookies, and session middleware in Laravel. Verify that Volo forwards the request metadata and response headers they need.

Cover unauthenticated, unauthorized, and authorized requests. Include a cross-tenant case when applicable. Use in-process tests for authorization and the real HTTP smoke test for session cookies through Volo.

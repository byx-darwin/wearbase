---
name: auth-and-authorization
description: "Review or change WearBase identity, session, CSRF, machine credentials, RPC permissions or transactional authorization checks."
---

# Authentication and authorization

Start with the [client authentication plan](../../../docs/agents/authentication.md). Identify the caller, accepted credential, authorization scope and retry behavior. Admin Web sessions and the [local Agent WebSocket](../../../docs/agent-stream.md) have separate credentials. Never accept a browser session as machine authorization or use the machine token for admin RPCs. Keep the local monitor on loopback with its own credential and reject proxy headers before Laravel normalization. Restrict Traceway to fixed queries. Only a separate authorized admin session may approve a specific patch. Require authenticator codes at login only. Preserve manual decisions, session-bound enterprise reauthentication for device changes, and audit records. Implement other client profiles when their integration is requested.

Consult the relevant [resolved Laravel guide](../writing-laravel-rust-apps/SKILL.md#locate-documentation-for-the-resolved-version) only when framework behavior matters. Use `authentication.md` for identity, `authorization.md` for policies or `session.md` for session semantics.

## WearBase admin v1

- Follow the [JSON handler](../../../apps/server/src/http/handlers/api.rs) and [PB dispatch](../../../apps/server/src/pb_transport.rs) into the [shared guards](../../../apps/server/src/shared/guards.rs). Resolve the `wb_session` cookie server-side. For protected writes verify Origin and the session-bound CSRF token. Preserve the existing challenge and proof flows for login and applications.
- Keep RPC authorization in the shared request rules and enforce business permissions in the service. Recheck mutable permissions, scope, revision and required one-time approvals inside the write transaction. UI visibility alone cannot authorize an operation.
- For audited writes pass the decoder to [audit::execute](../../../apps/server/src/modules/audit/service.rs). A malformed body with valid session and write binding must still produce a rejection attributed to the actor under the response request ID. See the [input skill](../validation-and-input/SKILL.md).

## Framework routes

- Check route groups in `apps/server/src/routes/`. WearBase admin login uses the cookie and request checks in the JSON and Protobuf handlers and the shared logic in `apps/server/src/modules/identity/service.rs`. The `/session` example exercises Laravel's own web session middleware.
- If Web sessions are enabled, use the server's `key:generate` command for local setup and a persistent environment-managed `APP_KEY` on deployment. Keep credentials out of source, logs, and responses.
- For routes using Laravel guards, apply policies or gates to a specific resource. Use the authenticated identity from the configured guard. Scope the query and authorization to the current tenant when the resource is tenant-owned.
- Keep password hashes and remember tokens out of JSON or view data. Follow existing model and response types.
- Keep host validation, cookies, and session middleware in Laravel. Verify that Volo forwards the request metadata and response headers they need.

Cover unauthenticated, unauthorized, and authorized requests. Include a cross-tenant case when applicable. Use in-process tests for authorization and the real HTTP smoke test for session cookies through Volo.

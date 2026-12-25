---
name: validation-and-input
description: "Change or review WearBase request decoding, field validation, partial updates, uploads or attribution of malformed admin requests."
---

# Validation and typed request input

Consult the relevant [resolved Laravel guide](../writing-laravel-rust-apps/SKILL.md#locate-documentation-for-the-resolved-version) only when framework behavior matters. Use `validation.md` for rules, `requests.md` for extraction or `errors.md` for the framework error mapping.

## WearBase admin v1

- Use the shared [IDL](../../../proto/wearbase/admin/v1) and preserve the [JSON and Protobuf contract](../../../docs/agents/api-contract.md). Keep domain validation and permissions in the shared service.
- For audited writes, supply the JSON `parse_body` or PB `decode` closure to [audit::execute](../../../apps/server/src/modules/audit/service.rs). An eager `Valid<T>` extractor can reject the request before actor attribution. Preserve the [session, Origin, CSRF and RPC checks](../auth-and-authorization/SKILL.md).
- Exercise malformed requests in [admin_api.py](../../../apps/server/tests/admin_api.py). With valid write binding, query the rejection by `X-Request-Id` and verify the actor. An invalid binding must not attribute the request to that user.

## Other Laravel routes

- Use Laravel typed body input (`#[laravel::input]` and `Valid<T>`) and typed query input (`#[laravel::query]` and `Query<T>`) in Laravel handlers. Laravel then produces the appropriate validation response for the route group. The Volo adapter forwards the HTTP body.
- Keep path parameters, query filters, and body data distinct. Put the body-consuming extractor last. Check the installed guide for `ValidRequest<T>` when a handler also needs request metadata.
- Declare who can submit each request input using the applicable `#[validate(...)]` or authorization hook. Enforce resource permissions independently of field validity.
- For PATCH requests, preserve the difference between an omitted field and explicit null. Use `Sometimes<T>` when the contract requires that distinction, and test both cases.
- Reuse framework validation rules for common cases. Keep a custom rule next to its input until another handler needs it.

For an API change, verify the expected field error and the persisted change on success. For a browser form, verify the redirect and session behavior of the actual route group. See the [testing skill](../testing-laravel-rust-apps/SKILL.md).

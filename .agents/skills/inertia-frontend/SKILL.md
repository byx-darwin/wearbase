---
name: inertia-frontend
description: "Manual reference for an explicitly selected Inertia integration in a Laravel Rust application with the Inertia feature enabled."
---

# Inertia frontend

WearBase uses [React and Astryx](../../../docs/agents/frontend.md). Follow that guide for the current admin platform. Use the following only when an explicitly targeted application already has the server feature, frontend dependency and entry point for Inertia.

## Inertia page work

- Read `inertia.md` from the [resolved Laravel documentation](../writing-laravel-rust-apps/SKILL.md#locate-documentation-for-the-resolved-version) for Rust page rendering, shared props, validation errors, and SSR. Use the [Inertia docs](https://inertiajs.com/docs/) for client APIs.
- Match server page names to existing client modules. Keep shared props small and omit secrets and unrelated model fields. Apply the application's typed input validation and authorization to forms.
- Follow existing client conventions for state, navigation, and forms. Check project configuration before using deferred props, SSR, or a particular asset tool.
- Run the project's existing frontend typecheck and build scripts. Verify the Laravel page response and form behavior with the applicable tests.

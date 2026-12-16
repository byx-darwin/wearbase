---
name: queues-and-workflows
description: "Design or verify WearBase Laravel job dispatch, worker retries, durable waits, events or scheduled tasks."
---

# Queues, workflows, and scheduling

Consult the relevant [resolved Laravel guide](../writing-laravel-rust-apps/SKILL.md#locate-documentation-for-the-resolved-version) only when framework behavior matters. Use `queues.md` for workers, `workflows.md` for durable waits, `events.md` for listeners or `scheduling.md` for scheduled jobs.

- Use jobs for work that needs retries, workflows for durable multistep processes or waits, events to decouple side effects, and in-process tasks for work that may be lost on restart.
- Check [app.rs](../../../apps/server/src/app.rs) for the Redis queue default and registered migrations. The isolated replay environment uses `QUEUE_CONNECTION=sync` to execute jobs inline. For worker tests, use a [disposable PostgreSQL cluster and Redis](../../../docs/agents/database.md). Apply migrations on the isolated database before running `cargo run --locked -p wearbase-server -- queue:work` from the workspace root.
- Keep business migrations in `database/migrations/` and queue migrations in `apps/server/database/queue-migrations/`. Use isolated Redis namespaces and verify job delivery and terminal failure handling.
- Give queued jobs owned data or stable IDs. Ensure the Rust modules for jobs, listeners, and workflows are compiled, and follow the installed guide for discovery or registration.
- Keep durable workflow side effects inside named replay-safe steps. Keep schedule callbacks thin so the underlying job or action can be tested directly.

Test dispatch and job behavior separately. A synchronous replay cannot establish worker delivery, retries or restart behavior. The existing smoke test covers in-flight HTTP requests. Test worker lifecycle separately when changing it. See the [testing skill](../testing-laravel-rust-apps/SKILL.md) for subsystem fakes.

## Durable workflows

For durable waits and retries, verify delayed job support in the Redis queue and configure a persistent store on PostgreSQL. Check the registered migrations before adding any workflow tables. Exercise a suspended workflow across worker restart in the isolated environment.

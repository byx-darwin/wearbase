# Documentation Index

## Getting Started

- [CLI Patterns](./cli-patterns.md) — argument parsing, error handling, output, and conventions for CLI tools.
- [Architecture](./architecture.md) — request flow, module ownership, and verification for the server and Web.
- [Config](./config.md) — config file format, env vars, XDG directories, and `.env` loading.
- [Shell Completions](./shell-completions.md) — how to generate and install tab completions.

## Development

- [TDD Guide](./tdd.md) — test-driven development workflow with `make test-watch`.
- [Pre-commit Usage](./pre-commit-usage.md) — how to install and run repository pre-commit hooks.
- [Release](./release.md) — release checklist, changelog, and distribution packaging.
- [Deployment](./deployment.md) — PostgreSQL bootstrap, HTTPS routing, and enterprise sign-in acceptance.
- [WearBase 管理平台与 Astryx](./frontend-astryx-integration.md) — 管理平台开发入口、接口对照、离线回归和联调验收。
- [WearBase v0.2 安全与运营规格](./specs/wf-2026-12-10-001-spec.md) — 企业登录渠道、操作二次验证、审计与两层限流。
- [WearBase v0.3 存储与通知规格](./specs/wf-2026-12-10-002-spec.md) — OSS/COS 测试对象读写、短信与邮件沙箱及结果查询。

## Reference

- [AGENTS.md](../AGENTS.md) — shared task entry points, authorization boundaries, and delivery rules.
- [Rust agent guide](./agents/rust.md) — Laravel Rust skills, server boundaries, and coding conventions.
- [Astryx development](./agents/frontend.md) — management platform, shared navigation, and permission checks.
- [API contracts](./agents/api-contract.md) — JSON, Protobuf, and client generation.
- [客户端鉴权规划](./agents/authentication.md) — 管理 Web 现行会话方案、小程序与 App 令牌、第三方签名、防重放和业务幂等验收。
- [Database acceptance](./agents/database.md) — isolated PostgreSQL, Redis, and upgrade verification.
- [Git workflow](./agents/git-workflow.md) — branches, pull requests, release approvals, and cleanup.
- [Verification checklist](./agents/verification.md) — checks by changed layer, isolated fixtures, and browser acceptance.
- [Issue tracker](./agents/issue-tracker.md) — GitHub workflow, ticket dependencies, and `rgf` commands.
- [Triage labels](./agents/triage-labels.md) — issue states and repository labels.
- [Domain documentation](./agents/domain.md) — terminology and decision records.
- [CONTRIBUTING.md](../CONTRIBUTING.md) — how to contribute.
- [SECURITY.md](../SECURITY.md) — security policy and vulnerability reporting.

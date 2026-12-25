# Documentation Index

## 应用与依赖监控

- [管理后台系统监控](observability-admin.md) — 八个原生页面、Traceway 项目隔离、告警评估与投递开关及本地真实回归。

- [系统监控第二版交互预览](previews/observability/v2/index.html) — 本地模拟八个页面，可切换权限和采集状态，从故障追踪到请求、日志和审批记录。查看[总览](previews/observability/v2/overview.png)、[调用瀑布图](previews/observability/v2/waterfall.png)、[模拟故障详情](previews/observability/v2/diagnosis.png)或[第一版](previews/observability/index.html)。已有 Chrome 和前端测试依赖时，在仓库根目录运行 `node docs/previews/observability/v2/regression.cjs` 离线回归。

- [Traceway 调用链和日志](agent-stream.md#traceway-调用链和日志) — 开关、上下游传播、[PostgreSQL 和 Redis 子链路](agent-stream.md#postgresql-和-redis-子链路)、数据边界和本地回读。

- [通知修复与待验收清单](agent-notification-followup.md) — 事件重试、投递去重、探活、队列状态和真实验收边界。

- [本地联调验收记录](agent-acceptance.md) — 实测数字、运行入口与外部验证边界。

- [通道配置和回放](agent-stream.md) · [dsh-agent 插件](../apps/dsh-agent/README.md) · [独立监控与企业微信](../apps/monitor/README.md)

- [本地 AI Agent 完整设计](../specs/local-ai-agent-design.md) — 组件、数据流、故障恢复、人工审批与 MR 准备。

- [本地 Agent 查询 Traceway 方案](../specs/agent-traceway-metrics-design.md) — 小程序、App、设备和其他业务接口的查询示例、时序图、计算口径与评审结论。

## Getting Started

- [CLI Patterns](./cli-patterns.md) — argument parsing, error handling, output, and conventions for CLI tools.
- [Architecture](./architecture.md) — [server modules](./architecture.md#业务模块), transaction boundaries, request flow and verification.
- [Config](./config.md) — config file format, env vars, XDG directories, and `.env` loading.
- [Shell Completions](./shell-completions.md) — how to generate and install tab completions.

## Development

- [TDD Guide](./tdd.md) — test-driven development workflow with `make test-watch`.
- [Pre-commit Usage](./pre-commit-usage.md) — how to install and run repository pre-commit hooks.
- [Release](./release.md) — release checklist, changelog, and distribution packaging.
- [Deployment](./deployment.md) — PostgreSQL bootstrap, HTTPS routing, and enterprise sign-in acceptance.
- [WearBase 管理平台与 Astryx](./frontend-astryx-integration.md) — 管理平台开发入口、接口对照、离线回归和联调验收。

## 已交付版本

- [WearBase v0.2 安全与运营规格](./specs/wf-2026-12-10-001-spec.md) · [#3](https://github.com/byx-darwin/wearbase/issues/3) · [合并提交](https://github.com/byx-darwin/wearbase/commit/784cd2a6db01bd85920e64929480f2326ebc35a7) — 企业登录、操作二次验证、审计与两层限流。
- [WearBase v0.3 存储与通知规格](./specs/wf-2026-12-10-002-spec.md) · [#12](https://github.com/byx-darwin/wearbase/issues/12) · [配置提交](https://github.com/byx-darwin/wearbase/commit/71a7da73a2f8c413b1650409dd6a1496ee19d2b2) — 对象存储、短信和邮件通道配置与结果查询。

以上为历史交付范围。后续变更按新任务处理。部署状态和外部服务验收以对应版本的独立证据为准。

## Reference

- [AGENTS.md](../AGENTS.md) — shared task entry points, authorization boundaries, and delivery rules.
- [Rust agent guide](./agents/rust.md) — Laravel Rust skills, server boundaries, and coding conventions.
- [Astryx development](./agents/frontend.md) — management platform, shared navigation, and permission checks.
- [本地 Agent 通道](./agent-stream.md) — Volo WebSocket 鉴权、DSH 独立探活、企微通知与诊断回执。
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

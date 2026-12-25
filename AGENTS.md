# WearBase Agent 指南

WearBase 是可穿戴设备运营平台，服务端使用 Laravel Rust 和 Volo-HTTP，管理平台使用 React 和 Astryx。Codex 和 Claude Code 共用本指南，[CLAUDE.md](CLAUDE.md) 只保留 `@AGENTS.md`。默认用中文沟通，沿用目标文件的语言和风格。按需选择技能和资料，用户明确指定的流程按约定执行。不要自动进入计划模式。

## 开始任务

1. 先区分查询、评审和实施。「合并了吗」「还能清理吗」先只读核实。评审先给出按风险排序的问题、位置和复现依据。收到实施指令后，沿用本轮已确认的范围与授权。
2. Git 任务开始或切换操作对象时运行 `pwd`、`git branch --show-current`、`git status --short --branch`。确认仓库、分支和已有改动。涉及多个工作树时先用 `git worktree list --porcelain` 定位。保留用户改动，不顺手重排或清理无关文件。
3. 按受影响的行为查找实现、调用方和验收条件。只读相关章节，复用仍然有效的证据，避免重复检索。跨端改动沿同一 RPC 追到两端。历史交接、旧 PR 和以往验收仅用于定位，当前行为以代码和实测为准。
4. 继续已有任务时核对上次完成的步骤、当前差异和未验证项。能从仓库或现有环境核实的先自行核实。同一范围已明确的选择无需再问。遇到阻塞先推进独立工作，只询问无法自行核实且影响结果的决定。

只读评审不要运行会改写文件的整套 pre-commit。按需使用只读检查，详见[提交钩子说明](docs/pre-commit-usage.md)。

## 按需读取

| 任务 | 入口和关键约束 |
| --- | --- |
| Rust、启动、路由、认证、持久化、队列 | 保持一个 Rust 服务端。按[业务模块表](docs/architecture.md#业务模块)定位 `apps/server/src/modules/<业务>/` 及模块指引。框架和工具链查 [Rust 规范与技能表](docs/agents/rust.md)。 |
| 新增客户端、登录、凭据、接口鉴权或敏感写入 | 按[客户端鉴权规划](docs/agents/authentication.md)明确调用方、凭据、权限和重试语义。管理 Web 沿用服务端 `wb_session`、Origin、CSRF、RPC 授权与事务内复核。受审计写入保留 `audit::execute` 内解码和操作者归属。小程序、移动 App 和第三方服务端方案按各自接入任务实施。 |
| JSON、Protobuf、字段或错误码 | 读[双协议契约](docs/agents/api-contract.md)，核对共享 IDL、两端路由、Web 客户端与生成物。保留 v1 错误结构、HTTP 状态、请求 ID、重试和双协议共享额度。 |
| Astryx 管理平台的页面、菜单、权限或交互 | 在 [apps/web/src](apps/web/src) 实施，按[前端指引](docs/agents/frontend.md)核对原版样式、共享菜单清单、`/admin` 深链接和实际接口。Mock 单列，服务端仍须独立授权。 |
| 数据库迁移、Redis、并发 | 读[数据库验收](docs/agents/database.md)，回放前核实独立实例与候选版本，迁移分别验证空库和旧数据。保留 Redis 原子计数和窗口语义。 |
| Agent、监控、指标与告警 | 查[通道契约](docs/agent-stream.md)。区分 Traceway 采集、事件持久化、WebSocket、DSH 通知与独立探活。补丁须绑定基线、人工审批后隔离验证，禁止自动上线。 |
| 漏洞、泄密或安全报告 | 优先执行[私密报告规则](SECURITY.md)，经授权后仅向维护者私下报告，禁止公开建单或评论。 |
| 常规规格、工单、评审意见 | 先看[工单流程](docs/agents/issue-tracker.md)和[领域术语](docs/agents/domain.md)。GitHub 工单使用 `rgf`，分类按[标签映射](docs/agents/triage-labels.md)。 |
| 提交、PR、合并、发版、清理 | 读[协作与发布流程](docs/agents/git-workflow.md)。核对目标分支、获批提交和实际 CI。 |
| 环境、部署、数据清理 | 读[部署说明](docs/deployment.md)。先核对目标环境、实际版本、服务管理方式、数据挂载和其他使用方。 |

## 服务端改动

- 从 RPC 或事件定位归属模块，沿 JSON、PB 或 WebSocket 入口追到业务规则和存储。业务逻辑放在模块内部，共用协议与校验放在 `shared/`，通用存储和外部适配放在 `infrastructure/`。跨模块改动先核对[依赖与事务](docs/architecture.md#依赖与事务)。
- 改身份、通知或故障流程时分别读[身份](apps/server/src/modules/identity/AGENTS.md)、[通知](apps/server/src/modules/notification/AGENTS.md)或[故障](apps/server/src/modules/incident/AGENTS.md)的专项验收要求。涉及多个模块时只沿实际调用链核对。
- 新增业务时先明确数据归属、调用方和验收用例，按实际需要在[模块入口](apps/server/src/modules/mod.rs)注册并更新业务模块表。不要为规划功能生成空目录、通用 CRUD 层或独立进程。

## 实施边界

- 提交、推送、合并、发版、部署、安装依赖、发布工单或评论、变更工单状态、真实外部发送和启用真实 AI 诊断都需要用户明确授权。计划或方案获批不自动授权这些操作。测试或预发布授权仅适用于指定环境。不可逆清理先确认对象和授权范围，保留仍在使用的数据及用户要求保留的回退路径。
- 密钥、令牌、Cookie、验证码、带凭据的连接串不得出现在命令、工具参数、日志、错误、截图、代码或提交中。使用受控环境或密钥管理器。仅输出脱敏结果。真实扫码、付费发送和云端写入按本次授权执行。
- 功能和缺陷修复遵循 [TDD](docs/tdd.md)，先写能复现预期行为的失败测试，再最小实现、重跑、重构。删除死代码，不用占位实现、`todo!()` 或压制错误交付。未经要求不加弃用层。禁止执行 `cargo clean`。
- 依赖、Helm 或外部资源变更先核对上游用法和安全状况。优先复用仍适用的研究，必要时在 `docs/research/` 补充。新增自动化通过 [Makefile](Makefile) 提供入口。
- 文档放在 `docs/` 并更新[文档索引](docs/index.md)。常规规格用 `specs/{feature-name}-{type}.md` 并更新[规格索引](specs/index.md)。RGF 工作流按其指定路径维护规格，避免复制。按仓库、工单、版本和目标匹配合同。以[已交付版本](docs/index.md#已交付版本)核对历史范围，不因旧缓存自动续跑。运行时状态留在 Git 外，未经要求不维护 `.claude/skills`。

## 验证和交付

按[验证清单](docs/agents/verification.md)组合受影响的检查。仅文档改动检查内容、链接和索引，涉及服务端目录或 Agent 指引运行 `make check-agent-sync`，变更检查脚本再跑 `make test-guards`。清理本轮创建的临时资源并核实残留。修复本次引入的问题并回归，单列既有失败、未验项和影响。

- 功能和修复说明预期行为、失败依据、实际修复和回归结果。涉及鉴权时同时验证允许和拒绝。
- Web 交互按角色、宽度和实际操作报告。区分模拟、本地真实进程、独立数据库、远端 CI、部署和第三方实测。
- 推送核对远端提交和该提交的 CI，合并核对目标分支实际改动。部署核对环境、运行版本、关键业务路径和回退方式。

修改后检查实际差异、暂存和未跟踪文件，运行 `git diff --check` 与 `git diff --cached --check`。如实说明未通过、未运行的检查及原因。

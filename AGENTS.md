# WearBase Agent 指南

WearBase 是可穿戴设备运营平台，服务端使用 Laravel Rust 和 Volo-HTTP，管理平台使用 React 和 Astryx。Codex 和 Claude Code 共用本指南，[CLAUDE.md](CLAUDE.md) 只保留 `@AGENTS.md`。默认用中文沟通，沿用目标文件的语言和风格。不要自动进入计划模式。

## 开始任务

1. 先区分查询、评审和实施。「合并了吗」「还能清理吗」先只读核实。评审先给出按风险排序的问题、位置和复现依据。收到实施指令后，沿用本轮已确认的范围与授权。
2. 操作 Git 前运行 `pwd`、`git branch --show-current`、`git status --short --branch`。确认仓库、分支和已有改动。涉及多个工作树时先用 `git worktree list --porcelain` 定位。保留用户改动，不顺手重排或清理无关文件。
3. 从下表选择与任务相关的入口，先找现有实现、调用方、测试和验收条件。跨端改动沿同一 RPC 追到两端。历史交接、旧 PR 和以往验收仅用于定位，当前行为以代码和实测为准。
4. 继续已有任务时核对上次完成的步骤、当前差异和未验证项。能从仓库或现有环境核实的先自行核实。范围或授权仍不明确时，只询问影响下一步的决定。

## 按任务读取

| 任务 | 先读什么，核对什么 |
| --- | --- |
| Rust、启动、路由、认证、持久化、队列 | 先读[架构与修改入口](docs/architecture.md)和 [Rust 规范与技能表](docs/agents/rust.md)。共享业务逻辑放在 `service/`、`domain/`，处理函数负责传输层。 |
| 新增客户端、登录、凭据、接口鉴权或敏感写入 | 按[客户端鉴权规划](docs/agents/authentication.md)明确调用方、凭据、权限和重试语义。管理 Web 沿用服务端会话。小程序、移动 App 和第三方服务端方案按各自接入任务实施。 |
| JSON、Protobuf、字段或错误码 | 读[双协议契约](docs/agents/api-contract.md)，核对共享 IDL、两端路由、Web 客户端与生成物。 |
| Astryx 管理平台的页面、菜单、权限或交互 | 在 [apps/web/src](apps/web/src) 实施，按[前端指引](docs/agents/frontend.md)核对原版样式、共享菜单清单、深链接和实际接口。 |
| 数据库迁移、Redis、并发 | 读[数据库验收](docs/agents/database.md)，先确认隔离资源与候选版本，分别验证空库和旧数据。 |
| 漏洞、泄密或安全报告 | 优先执行[私密报告规则](SECURITY.md)，经授权后仅向维护者私下报告，禁止公开建单或评论。 |
| 常规规格、工单、评审意见 | 先看[工单流程](docs/agents/issue-tracker.md)和[领域术语](docs/agents/domain.md)。GitHub 工单使用 `rgf`，分类按[标签映射](docs/agents/triage-labels.md)。 |
| Git、PR、合并、发版、清理 | 读[协作与发布流程](docs/agents/git-workflow.md)。核对目标分支、获批提交和实际 CI。 |
| 环境、部署、数据清理 | 读[部署说明](docs/deployment.md)。先核对目标环境、实际版本、服务管理方式、数据挂载和其他使用方。 |

## 实施边界

- 提交、推送、合并、发版、部署、安装依赖、发布工单或评论、变更工单状态都需要用户明确授权。测试或预发布授权仅适用于指定环境。不可逆清理先确认对象和授权范围，保留仍在使用的数据及用户要求保留的回退路径。
- 密钥、令牌、Cookie、验证码、带凭据的连接串不得出现在命令、工具参数、日志、错误、截图、代码或提交中。使用受控环境或密钥管理器。仅输出脱敏结果。真实扫码、付费发送和云端写入按本次授权执行。
- 功能和缺陷修复先写能复现预期行为的失败测试，再最小实现、重跑、重构。删除死代码，不用占位实现、`todo!()` 或压制错误交付。未经要求不加弃用层。禁止执行 `cargo clean`。
- 依赖、Helm 或外部资源变更先核对上游用法和安全状况。已有研究看 `docs/research/`，必要时在那里补充。新增自动化通过 [Makefile](Makefile) 提供入口。
- 文档放在 `docs/` 并更新[文档索引](docs/index.md)。常规规格用 `specs/{feature-name}-{type}.md` 并更新[规格索引](specs/index.md)。RGF 工作流按其指定路径维护规格，避免复制。运行时状态留在 Git 外，未经要求不维护 `.claude/skills`。

## 验证和交付

按[验证清单](docs/agents/verification.md)逐层验证受影响的行为。仅改文档时检查内容、链接和索引，涉及 Agent 指引还要运行 `make check-agent-sync`。检查失败先定位、修复并重跑，不把跳过当作通过。

结束前检查 `git diff --check`、实际差异和未跟踪文件。说明改了什么、在哪里验证、哪些场景仍未验证及原因。区分本地、远端 CI、测试环境和真实第三方结果。推送后核对远端提交，CI 对应到该提交，合并后核对目标分支实际包含的改动。

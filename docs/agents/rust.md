# WearBase Rust 开发规范

跨模块改动或不确定归属时，用[架构图](../architecture.md)定位代码和测试。工具链按 [rust-toolchain.toml](../../rust-toolchain.toml) 固定，版本下限、Rust 2024 edition 和工作区 lint 以 [Cargo.toml](../../Cargo.toml) 为准。升级工具链时再核对最新稳定版。

## Laravel Rust 和 Volo-HTTP

根据实际改动选择技能，只查相关框架章节。已有实现和已解析版本未变时复用已核实的结论。使用可选能力前核对[服务端清单](../../apps/server/Cargo.toml)的 features、[已解析版本](../../Cargo.lock)和[应用装配](../../apps/server/src/app.rs)。服务端包名为 `wearbase-server`。

| 任务 | 技能 |
| --- | --- |
| 装配、路由、中间件、框架文档版本 | [Writing Laravel Rust applications](../../.agents/skills/writing-laravel-rust-apps/SKILL.md) |
| 类型化请求、输入验证、部分更新 | [Validation and input](../../.agents/skills/validation-and-input/SKILL.md) |
| 会话、守卫、登录、授权策略 | [Authentication and authorization](../../.agents/skills/auth-and-authorization/SKILL.md) |
| SQL 驱动、模型、查询、迁移 | [Database and models](../../.agents/skills/database-and-models/SKILL.md) |
| 任务、事件、队列、调度 | [Queues and workflows](../../.agents/skills/queues-and-workflows/SKILL.md) |
| Laravel 行为测试和 Volo HTTP 冒烟测试 | [Testing Laravel Rust applications](../../.agents/skills/testing-laravel-rust-apps/SKILL.md) |
| 升级 Laravel 或 Volo | [Upgrading Laravel Rust](../../.agents/skills/upgrading-laravel-rust/SKILL.md) |
| 仅在明确指定且目标应用已启用 Inertia 时 | [Inertia frontend](../../.agents/skills/inertia-frontend/SKILL.md)。当前 React 后台按 [Astryx 指引](../frontend-astryx-integration.md)开发。 |

## 服务边界

- 按[模块表](../architecture.md#业务模块)确定操作归属。业务查询写在模块私有仓储，内存适配和公共事务设施按[依赖与事务](../architecture.md#依赖与事务)维护。为稳定协议保留的服务名不决定 Rust 文件的归属。

- 共享契约由 [Proto](../../proto/wearbase/admin/v1) 定义。JSON 路由组自动添加 `/api`，PB 路由写完整 `/pb` 路径。传输层保留 v1 错误结构、HTTP 状态、请求 ID 和重试语义。权限检查、状态变更、审计和限流按[架构约定](../architecture.md)实现。
- 业务迁移放在 [database/migrations](../../database/migrations)，队列迁移放在 [queue-migrations](../../apps/server/database/queue-migrations)。新增迁移核对已有数据升级和空库初始化。不要通过修改已部署迁移来改变历史。
- HTTP、IPC、环境、CLI、文件、队列和反序列化输入在边界验证。标识符使用字符白名单。限制字符串字节数、集合大小、数字范围、请求体、并发、超时、递归深度及解压后大小。外部数值计算选用检查、饱和或明确的环绕运算。
- 外部文件路径用 [wearbase_core::SafePath](../../crates/core/src/lib.rs)，路径片段禁止分隔符。规范化前拒绝绝对路径、`..` 和 NUL。对外部 URL 校验协议和目标，拒绝私网、回环和链路本地地址，连接时固定已验证的解析结果。
- SQL 用参数绑定。子进程按 argv 传参，禁止拼接用户输入到 Shell。使用 `regex` 处理不可信文本并限制外部模式长度。
- 新 TLS 代码使用 `rustls` 的 `aws-lc-rs` 后端。令牌和 MAC 等秘密用常量时间比较。密码使用 Argon2id，目标机器上校准到至少 250 ms。用操作系统随机源生成密钥、令牌、nonce 和安全标识。设计密钥轮换时允许多把有效密钥。
- 使用 `secrecy` 包装秘密。类型实现 `Debug`，含秘密时手写脱敏实现并测试。使用 `tracing` 的结构化字段，按严重度选择级别。异步边界用 `#[instrument]` 并跳过敏感或大型参数。生产使用 JSON 日志，本地便于阅读。生产代码禁用 `println!` 和 `dbg!`。

## Rust 编码与测试

- crate 根使用 `#![forbid(unsafe_code)]`，通过工作区 lint 覆盖 Rust 2024 兼容性、缺失文档和 Debug 实现。模块写 `//!`，公开项写文档，按需提供示例及 Errors、Panics、Safety 章节。需要检查渲染时用 `cargo doc --no-deps`。
- 生产代码禁用 `unwrap()`、`expect()`。可失败操作返回 `Result`，传播时用 `context` 或 `with_context` 增加脱敏上下文。领域或库错误用 `thiserror`，CLI 诊断用 `miette`，非 CLI 应用层可用 `anyhow`。仅不可恢复的内部错误可 panic。
- 用 newtype、枚举、`NonZero*` 和私有字段约束状态。转换优先 `From`、`TryFrom`、`FromStr`，自定义语法先核对目标 crate 的解析库。小类型用构造函数，超过五个字段优先使用构建器。已引入 `typed-builder` 时复用它，否则使用现有构造方式或手写构建器。库类型可能扩展时标记 `#[non_exhaustive]`。公共接口优先明确类型。
- 使用强类型 serde 模型，仅动态结构用 `serde_json::Value`。JSON 字段遵守 lowerCamelCase。按兼容要求使用 alias、default 和 `skip_serializing_if`。空集合足以表达语义时直接用集合。部分更新要保留缺省、清空、设置之间的区别。可调参数沿用现有配置入口，新配置优先考虑 `config` 与 YAML。
- Tokio 显式启用需要的 features。优先消息传递和 `tokio::sync::mpsc`，有测量依据再选 `flume`。非 Send 或非 Sync 资源交给专用 actor 或线程。并发映射优先 `DashMap`，低频更新共享配置优先 `ArcSwap`。阻塞操作用 `spawn_blocking`，成组任务优先 `JoinSet`，处理每个任务的结果与 panic。优先原生异步 trait，需要对象安全时记录选用 `async-trait` 的原因。
- 导入按标准库、第三方、本地分组，显式导入。使用 rustfmt 和 Rust 命名约定。函数职责单一。优化前测量，优先借用、预分配、单次迭代和安全类型转换。按数据选择 `Arc`、`Cow<str>`、`Bytes`，有性能证据再引入小容器或 Criterion。Clippy 例外须局部说明理由。
- 先查目标 crate 的 `dependencies` 和 `dev-dependencies`。工作区声明和传递依赖不会自动成为该 crate 的直接依赖。本文提及的库仅在已声明时使用，需引入新库时先核对现有实现与授权。优先复用工作区和纯 Rust 实现。按维护状态、安全历史和兼容范围选择版本。用包管理器安装或升级，避免手改清单和锁文件来安装依赖。提到的工具和库都不构成安装授权。
- 单元测试放在同文件的 `#[cfg(test)] mod tests`，命名 `test_should_<expected_behavior>`。覆盖成功和错误路径，用 `matches!` 验证错误。[core](../../crates/core/Cargo.toml) 已声明 `rstest` 和 `proptest`，可用来做参数化和属性测试。[服务端](../../apps/server/Cargo.toml) 优先用普通 `#[test]`、表驱动用例和已有隔离夹具。公开示例用文档测试，慢测标记 `#[ignore]` 并单列执行结果。
- [验证清单](verification.md)列出了 Rust、进程、数据库和跨端契约的检查。按变更范围组合执行。

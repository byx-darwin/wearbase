# WearBase 架构

WearBase 服务端采用模块化单体。一个 `wearbase-server` 进程装配 Laravel Rust、Volo-HTTP 和各业务模块。React + Astryx 管理端独立构建，和服务端共享 Protobuf 契约。监控程序和本机 DSH 保持独立运行。

| 位置 | 职责 |
| --- | --- |
| [apps/server](../apps/server) | Laravel 应用、Volo-HTTP 进程、后台 API 和 Rust 测试 |
| [apps/dsh-agent](../apps/dsh-agent/README.md) | 本机 DSH 独立探活与企微通知、指标工具、诊断与批准后的离线验证 |
| [apps/monitor](../apps/monitor/README.md) | 服务器独立探测、磁盘暂存与故障补报 |
| [apps/web](../apps/web) | 后台 Web，使用同源 HTTP/JSON 访问服务端 |
| [proto/wearbase/admin/v1](../proto/wearbase/admin/v1) | 管理端 JSON 与 PB 共用的消息和服务定义 |
| [database/migrations](../database/migrations) | WearBase 业务表和初始数据迁移 |
| [crates/core](../crates/core) | 工作区共享的 Rust 代码 |

## 启动和请求路径

[main.rs](../apps/server/src/main.rs) 读取进程环境、装配进程日志并运行 Laravel 命令。生产进程和进程内 HTTP 测试共用 [app::configure](../apps/server/src/app.rs)，它注册业务及队列迁移，装配 AppState，并交给 [routes/mod.rs](../apps/server/src/routes/mod.rs) 注册路由组。[config.rs](../apps/server/src/config.rs) 解析 WearBase 运行配置，[deployment.rs](../apps/server/src/deployment.rs) 提供部署版本。

```text
main.rs → app::configure
             └─ Laravel Application（配置、迁移、AppState、路由组）

Volo-HTTP → volo_adapter.rs → Laravel 路由
  ├─ /api/admin/v1 → 模块 JSON 处理函数或共用通道分发 ┐
  ├─ /pb/admin/v1  → pb_transport.rs ─────────────┴→ 模块用例 → 领域规则
  │                                                   └→ Store → 内存或 PostgreSQL
  ├─ /api/v1/agent/* → incident/socket.rs
  └─ /api/v1/monitor/ingest → incident/monitor.rs

Redis 按部署配置承载短期认证状态和限流计数。
```

[console.rs](../apps/server/src/console.rs) 实现 `serve` 的监听和启动。[volo_adapter.rs](../apps/server/src/volo_adapter.rs) 处理连接信息、HTTP body 和流式响应与 Laravel 的适配。运维路由由路由组入口注册，健康检查、流式演示和 Laravel 会话演示的处理函数在 [operations.rs](../apps/server/src/http/handlers/operations.rs)。

[本地 Agent 通道](agent-stream.md)使用同一个 Volo-HTTP 监听器。[适配器](../apps/server/src/volo_adapter.rs)仅对精确路径提取一次性升级句柄。[Laravel 处理函数](../apps/server/src/modules/incident/socket.rs)通过机器鉴权后才会返回 101。连接建立后只使用 JSON 文本帧，不经过管理 v1 RPC。

[指标模块](../apps/server/src/infrastructure/integrations/traceway.rs)根据 Laravel 请求完成事件记录 HTTP 数据，并可独立采样 PG 和 Redis。[事件派发](../apps/server/src/modules/incident/repository.rs)在 PostgreSQL 管理租约和回执。[审批事务](../apps/server/src/modules/incident/repository/ops_admin.rs)复核权限和补丁。服务器监控以独立身份经回环接口补报，不能执行管理操作。故障记录与 Traceway 采集并行。[调用链和集中日志](agent-stream.md#traceway-调用链和日志)在 HTTP 请求作用域内共享服务端请求 ID，按信号独立启用。[SQL 与 Redis 子链路](agent-stream.md#postgresql-和-redis-子链路)从 Laravel 请求作用域关联，仓储无需逐句埋点。通知订阅和诊断任务使用独立的 WebSocket 与凭据。只有本机 DSH 访问企业微信群机器人。完整时序见[设计](../specs/local-ai-agent-design.md)。

## 服务端模板基线与协议兼容

服务端传输层集成自 rust-lib-template 的 `57b38579c589690bc21d887c73f61d47d2e6a6a2`。模板的 PB 编解码和双层配额接口由 [server-support](../crates/server-support/src/lib.rs) 提供。WearBase 继续解析业务规则并执行原有的 Redis 原子计数，跨实例的 Redis 窗口以纪元对齐，本地内存窗口从首次使用起算。 [模板提交](https://github.com/byx-darwin/rust-lib-template/commit/57b38579c589690bc21d887c73f61d47d2e6a6a2)

[HTTP 错误边界](../apps/server/src/http/errors.rs) 在 Laravel 路由器之前为 `/api` 和 `/pb` 生成服务端请求 ID。该 ID 贯穿内核、`X-Request-Id` 响应头和敏感操作审计。框架错误按路径输出 WearBase 原有 JSON `{code,msg,data?}` 或 `google.rpc.Status`，PB 第一项详情仍是 `wearbase.admin.v1.BusinessError`。例如未知路由和错误方法使用业务码 `40401`，HTTP 分别保留 `404` 和 `405`。请求体超过 Laravel 接口上限时，HTTP 保留 `413`，业务码为 `40001`，字段原因为 `body/too_large`。响应保留 `Allow`、`Retry-After` 等协议头。

## 业务模块

[模块注册表](../apps/server/src/modules/mod.rs)按业务划分。一个 RPC 服务可以覆盖多个模块，已有协议名和前端深链接保持稳定。

| 业务模块 | 数据和操作归属 | 从哪里追踪 |
| --- | --- | --- |
| [identity](../apps/server/src/modules/identity/mod.rs) | 企业身份、登录、准入申请和审批、会话、个人邮箱和验证器 | [登录](../apps/server/src/modules/identity/service.rs) · [申请](../apps/server/src/modules/identity/access.rs) · [身份验收](../apps/server/src/modules/identity/AGENTS.md) |
| [iam](../apps/server/src/modules/iam/mod.rs) | 后台用户、角色授予范围、权限字典、菜单规则和接口授权 | [角色与权限](../apps/server/src/modules/iam/service.rs) · [菜单](../apps/server/src/modules/iam/menu_rules.rs) · [授权事务](../apps/server/src/modules/iam/repository.rs) |
| [organization](../apps/server/src/modules/organization/mod.rs) | 部门树、重名与循环检测、删除约束。部门 RPC 保留在 AccessService | [规则](../apps/server/src/modules/organization/domain.rs) · [查询与写入](../apps/server/src/modules/organization/repository.rs) |
| [storage](../apps/server/src/modules/storage/mod.rs) | OSS、COS、存储桶和命名位置 | [对象读写](../apps/server/src/modules/storage/service.rs) · [位置变更](../apps/server/src/modules/storage/topology.rs) |
| [notification](../apps/server/src/modules/notification/mod.rs) | 短信场景、模板、邮件、试发与回执 | [发送](../apps/server/src/modules/notification/service.rs) · [幂等绑定](../apps/server/src/modules/notification/domain/send.rs) · [通知验收](../apps/server/src/modules/notification/AGENTS.md) |
| [quota](../apps/server/src/modules/quota/mod.rs) | RPC 目录、接口和个人配额、计数与窗口 | [规则](../apps/server/src/modules/quota/service.rs) · [计数](../apps/server/src/modules/quota/ratelimit.rs) |
| [audit](../apps/server/src/modules/audit/mod.rs) | 受审计写入的操作者、请求 ID、成功和拒绝记录 | [执行入口](../apps/server/src/modules/audit/service.rs) · [查询与清理](../apps/server/src/modules/audit/repository.rs) |
| [observability](../apps/server/src/modules/observability/mod.rs) | 管理后台监控查询、逐项权限复核及独立阈值规则 | [读取契约](../specs/observability-admin-design.md) |
| [incident](../apps/server/src/modules/incident/mod.rs) | 故障、Agent 派发、逐状态通知、人工审批。管理 RPC 保留在 AuditService | [审批](../apps/server/src/modules/incident/service.rs) · [派发与回执](../apps/server/src/modules/incident/repository.rs) · [故障验收](../apps/server/src/modules/incident/AGENTS.md) |

后续应用管理、业务会员、可穿戴设备和健康数据分别归入 `application`、`member`、`device` 和 `health`。这些名称是未来模块的归属约定。当前的开通申请属于 identity，后台员工属于 iam，运维健康检查属于 HTTP 运维路由。新增 App 或设备协议时按[调用方鉴权](agents/authentication.md)明确身份和数据范围。

## 依赖与事务

- 在模块内用 `handler.rs` 适配 HTTP，用 `service.rs` 或具名用例处理授权和操作，领域规则由两种存储实现共用。按需要拆文件，例如 [organization](../apps/server/src/modules/organization) 的 `domain.rs` 同时供内存和 PostgreSQL 调用。新增跨模块调用优先使用归属模块的用例或公开类型，`repository` 在模块内私有。
- [共用 HTTP 处理](../apps/server/src/http/handlers/api.rs)保留 Cookie、错误应答和审计解码。存储与通知通过[共用 RPC 表](../apps/server/src/http/channels.rs)分别进入[存储](../apps/server/src/modules/storage/service.rs)和[通知](../apps/server/src/modules/notification/service.rs)用例。[共享通道](../apps/server/src/shared/channels.rs)负责配置、授权、查询和结果转换，不能反向调用这两个模块。只有通知用例刷新待定回执并重新鉴权读回。
- [应用上下文](../apps/server/src/shared/context.rs)、[公共错误](../apps/server/src/shared/types.rs)和[请求校验](../apps/server/src/shared/guards.rs)由各模块共享。[库入口](../apps/server/src/lib.rs)保留现有调用方使用的导出路径。业务代码按模块定位。
- [Store](../apps/server/src/infrastructure/store.rs)在内存和 PostgreSQL 间选择。内存按操作拆分并共用同一把锁。模块的 `repository.rs` 为同一 `SqlStore` 实现业务查询，公共写锁、事务内鉴权、会话和短期状态留在 [infrastructure](../apps/server/src/infrastructure)。私有文件限制了导入，但 `SqlStore` 的方法在 crate 内仍可调用，评审需要核对实际读写归属。
- 准入审批的预览和提交分别对照[内存](../apps/server/src/infrastructure/store/admission.rs)与 [PostgreSQL](../apps/server/src/modules/identity/repository.rs)。提交时申请、账号、角色和审计保持在同一事务。授权变更与会话撤销也要共用原写锁。新增跨模块写入时说明由哪个用例开启事务、锁的顺序和失败时应回滚的记录，并补并发或回滚断言。
- 验证器更换由 identity 管理[票据与挑战规则](../apps/server/src/modules/identity/replacement.rs)和[轮换事务](../apps/server/src/modules/identity/repository/replacement.rs)。登录和换绑共用[绑定行锁](../apps/server/src/infrastructure/sql_store/sessions.rs)，防止把旧密钥验证的时间步写到新绑定上。
- 以部门变更为例，从 [JSON 路由](../apps/server/src/routes/api.rs) 或 [PB 分发](../apps/server/src/pb_transport.rs) 追到 [save](../apps/server/src/modules/organization/service.rs)，对照 [内存实现](../apps/server/src/infrastructure/store/departments.rs)和 [SQL 实现](../apps/server/src/modules/organization/repository.rs)。修改校验时同时验证正常保存、版本过期和循环引用。

## 修改入口

| 要改的内容 | 从这里开始 | 对应验证 |
| --- | --- | --- |
| 应用装配、路由组、启动参数 | [app.rs](../apps/server/src/app.rs)、[routes/mod.rs](../apps/server/src/routes/mod.rs)、[console.rs](../apps/server/src/console.rs) | [application_routes.rs](../apps/server/tests/application_routes.rs)、[smoke.py](../apps/server/tests/smoke.py) |
| JSON 接口、HTTP 状态、浏览器 Cookie | [routes/api.rs](../apps/server/src/routes/api.rs)、[http/handlers/api.rs](../apps/server/src/http/handlers/api.rs)、[Web API 客户端](../apps/web/src/api/client.ts) | [admin_api.py](../apps/server/tests/admin_api.py) |
| 二进制 Protobuf 接口、错误和元数据 | [routes/pb.rs](../apps/server/src/routes/pb.rs)、[http/handlers/pb_http.rs](../apps/server/src/http/handlers/pb_http.rs)、[pb_transport.rs](../apps/server/src/pb_transport.rs) | [pb_api.py](../apps/server/tests/pb_api.py)、[pb_replay.rs](../apps/server/tests/pb_replay.rs) |
| 企业登录、准入审批、权限、TOTP | [identity](../apps/server/src/modules/identity) 和 [iam](../apps/server/src/modules/iam) | [access_flow.rs](../apps/server/tests/access_flow.rs)、对应的 HTTP/PB 测试 |
| 持久化、事务和短期认证状态 | [store.rs](../apps/server/src/infrastructure/store.rs)、[sql_store.rs](../apps/server/src/infrastructure/sql_store.rs)、[short_term.rs](../apps/server/src/infrastructure/short_term.rs)、[业务迁移](../database/migrations) | [pg_concurrency.py](../apps/server/tests/pg_concurrency.py)、相关 Rust 测试 |
| 请求或响应字段、共享服务定义 | [Proto 源文件](../proto/wearbase/admin/v1)、[Rust 生成配置](../apps/server/build.rs)、[Web 生成命令](../apps/web/package.json) | 两端契约、生成漂移及调用测试 |

- JSON 路由交给 Laravel 的 `api` 组添加 `/api` 前缀。Protobuf 声明完整的 `/pb` 路径，并通过自身的传输检查进入服务层。`/session` 属于 Laravel 的 `web` 组，演示框架会话。WearBase 后台登录和会话由后台处理函数及共享认证服务负责。
- 按[业务模块](#业务模块)维护共享行为。处理函数负责解码、传输层检查和应答，修改后台行为时追踪 JSON 与 Protobuf 的两个入口。
- 从 `.proto` 修改共享契约，经构建脚本或 Web 生成命令更新类型。业务迁移和 Laravel 队列迁移分别位于仓库根目录的 `database/migrations/` 与 `apps/server/database/queue-migrations/`。

[出站 HTTP 客户端](../apps/server/src/infrastructure/integrations/outbound_http/mod.rs) 同步自 [rust-lib-template 0bc76c1](https://github.com/byx-darwin/rust-lib-template/commit/0bc76c159ff4f999cb35027406b7cf0c19ac722b)。启动时拒绝 `HTTP_CLIENT_UPSTREAMS` 中的重复别名。每次请求校验 DNS 返回的全部地址，固定本次连接地址并保留原域名进行 TLS 验证。取消查询时一并停止 DNS 的 TCP 回退任务。为规避 Volo 0.6 的连接复用问题，当前关闭 HTTP/1 连接复用。日志过滤底层 DNS、客户端和 TLS 诊断，仅记录脱敏后的请求结果。

[企业微信登录](../apps/server/src/modules/identity/enterprise/wecom.rs) 仅将 `GET https://qyapi.weixin.qq.com/cgi-bin/auth/getuserinfo` 接入共享客户端。授权码只用一次，遇到限流、服务不可用、超时或断连均不重发。等待响应头最多 3 秒，总期限 8 秒，响应上限 16 KiB。应用令牌的获取、缓存和失效处理沿用原逻辑。

[飞书登录](../apps/server/src/modules/identity/enterprise/feishu.rs) 通过 Volo 客户端向固定的飞书 HTTPS 地址发送用户资料 GET。资料查询最多尝试三次，含重试共用 8 秒期限，响应上限为 16 KiB。授权码兑换 POST 仍由原客户端单次发送，飞书业务错误继续由登录适配层解释。现有 `FEISHU_*` 配置即可启用飞书登录。

管理后台仅在登录（含首次绑定）时校验验证器动态码。角色分配、角色权限变更、故障审批和存储、通知配置不再要求 TOTP。敏感写入仍在事务内复核当前权限、目标和版本，并写入审计。IAM 差异预览仍由业务确认配置控制，确认票据只能使用一次。

旧版逐笔验证的三个 RPC 已移除，JSON 和 Protobuf 均返回 404。角色、通道配置、故障审批及换绑请求已删除旧验证字段，原字段编号和名称保留给 Protobuf，禁止复用。升级时同步更新管理 Web 和使用旧接口的客户端。

[清理迁移](../database/migrations/2026_01_31_000000_retire_admin_step_up.rs) 移除旧策略表、管理权限、相关接口授权和限额、旧菜单及逐笔验证票据。受影响的角色版本递增一次，显式空接口列表仍拒绝访问。历史策略审计保留可读。部署前保留数据库备份，回退到依赖旧表的版本时需一并恢复对应数据。

角色权限配置支持同时保存「可授予角色」。只有当前持有内置管理员角色的会话可修改委派范围，原有权限的检查继续生效。旧角色默认按权限子集判断。配置了明确范围的账号只能授予范围内的角色，多角色的明确范围取并集。明确范围为空时不允许委派。角色分配和带角色的入职审批在同一事务复核权限与委派范围。角色权限预览的确认凭据绑定所提交的完整范围，修改通过既有的角色权限审计记录。

角色编辑也可限定「接口授权」，目标须是已注册的受保护 RPC。旧角色继承现有权限判断。多个角色的明确接口范围取并集，明确范围为空时禁止调用受范围控制的接口。后台从同一次 PostgreSQL 请求规则查询读取有效会话、接口授权和限流配置，JSON 与 Protobuf 共用判定。接口授权和原有业务权限必须同时通过。

内置管理员负责设置接口范围。更改范围或向成员新增带接口范围的角色时，服务端在提交变更的事务内注销受影响成员的会话，成员重新登录后按新范围使用后台。内置管理员的会话保留。登录、退出、会话恢复、个人安全、公开申请证明和菜单加载仍走原有入口。

## 个人安全

登录后的「个人详情」复用已配置企业身份提供方重新核验。服务端把 OAuth 状态绑定到当前会话及独立的浏览器 Cookie。更换验证器需在原会话内重新核验同一企业身份，然后使用一次性挑战领取新设备二维码。用户确认已保存新设备后，服务端校验短期加密票据、当前会话及原绑定摘要，在同一事务内替换密钥、清理旧票据并审计。原设备立即失效，新设备在下次登录时首次校验。验证器更换不影响已登录会话。

`ProfileService` 供登录用户读取、绑定及更改本人的已验证邮箱。邮箱验证沿用已配置的 SMTP 收件范围，挑战绑定当前会话与收件地址，有效期 5 分钟，最多尝试 5 次。每个账号间隔至少 60 秒且每小时最多发送 5 次，所有会话共用额度。PostgreSQL 用应用密钥加密保存已绑定邮箱、待确认地址及验证码，确认时同事务消费挑战和写入审计。邮箱是个人联系方式。

开通申请只接受尚未建档的企业身份。同一身份重复提交时复用待审记录，驳回后可重新申请。已有账号（含停用）提交或批准遗留申请均返回 `40902`，审批人仍可驳回遗留申请。账号状态由用户管理维护。查询个人进度优先返回待审记录，其余按提交时间和编号倒序排列。历史缺失时间不回填。批准后新账号初始版本为 1，附带初始角色时为 2。

## 敏感操作审计

开通申请审批、角色分配、角色权限变更及策略保存使用服务端生成的 `X-Request-Id`。操作成功与审计记录在同一个 PostgreSQL 事务中提交。通过限流检查后的业务拒绝会记录请求 ID、已验证的操作者、操作、时间和业务码，首次差异预览属于确认流程。提交失效确认凭据时，即使接口返回新预览，仍记录本次拒绝。记录只存这些元数据。

`AuditService.ListEvents` 供具备 `audit:read` 的会话查询，支持关联 ID、操作者 ID、操作、结果、RFC 3339 时间范围以及游标分页。时间范围包括开始、不包括结束。迁移授予内置管理员审计读取权限并递增角色版本，授权其他角色需要操作者本身拥有审计权限。

审计默认保留 90 天。可通过 `AUDIT_RETENTION_DAYS` 配置 1 至 365 天。查询按保留期过滤，PostgreSQL 模式的 Laravel 调度器每日运行 `audit:prune` 删除过期记录。部署可由现有调度进程运行 `schedule:run` 或 `schedule:work`，也可用服务器二进制执行 `audit:prune`。升级时先运行数据库迁移。

## 敏感写入防重放

| 操作 | 重复提交时的处理 |
| --- | --- |
| 申请审批 | 事务内检查待审批状态和 `expectedRevision`。已审批的申请再次提交返回 HTTP 409、业务码 `40902`，客户端重新查询。 |
| 角色分配、权限修改 | 提交时重查权限和版本，启用差异预览时一次性消费确认凭据。旧版本不能覆盖新授权。 |
| 验证码 | 登录挑战和 TOTP 时间步防止复用。短信场景测试和个人邮箱验证码在发出前登记重发间隔。 |
| 通知试发 | `NotificationService/SendTest` 在调用外部通道前登记 `PENDING`，重试返回同一记录的当前脱敏状态。 |

### 通知试发契约

[SendTestNotificationRequest](../proto/wearbase/admin/v1/integrations.proto) 可携带 `idempotencyKey`（PB 字段 5），使用 16 个随机字节编码成 32 位小写十六进制。每次新操作生成一个键，同一操作重试沿用原键。每次请求仍执行限流、会话、来源、CSRF、接口权限、业务权限和目标白名单校验。

- [请求绑定](../apps/server/src/modules/notification/domain/send.rs)按操作者和 RPC 隔离键。通道、模板 ID、规范化目标和排序后的变量共同参与服务端加密摘要。JSON 和 PB 共用绑定。键格式错误或同键提交不同内容时返回 `40001`，字段 `idempotencyKey` 的原因分别为 `invalid`、`reused`。
- [PostgreSQL](../apps/server/src/infrastructure/sql_store/integration.rs) 在同一事务里复核操作者和配置、查重并插入记录，唯一索引防止同键重复登记。[内存模式](../apps/server/src/infrastructure/store/integration.rs) 仅在单进程生命周期内有效。旧客户端省略键时，同一操作者在 60 秒内发送相同内容会取回原记录，包括由新客户端创建的记录。
- [管理页面](../apps/web/src/pages/integrations/NotificationTest.tsx) 在当前表单保留未决操作的键。网络失败或 `PENDING` 时，用相同内容手动重试可取回记录。关闭页面或更换发送内容后不保证沿用原键。若已有记录 ID，优先通过 `NotificationService/GetResult` 查询。进程在登记后中断也可能留下待确认记录，禁止自动补发。
- 绑定随通知记录清理。到期但尚未清理的键返回 `40001` 和 `expired`。清理后无法识别历史重试。幂等键用于防止同一操作重复提交，无法阻止有权限的调用方使用新键发起另一次操作。

## 接口和个人限流

拥有 `rate-limit:manage` 的运营管理员可在「限流配置」查看、保存或恢复接口额度。服务端按已注册的 RPC 名称识别接口。JSON 和 Protobuf 共用计数，JSON 的 `GET /api/admin/v1/session` 对应 `AuthService/GetSession`。已登录、未登录和鉴权失败的请求都计入实际调用的接口。

旧配置 `RATE_LIMIT` 和 `RATE_WINDOW_SECONDS` 作为每个接口的部署默认值，未设置时为每 60 秒 100 次。升级前核对取值，`RATE_LIMIT` 接受 0 至 4,294,967,295，`RATE_WINDOW_SECONDS` 接受 1 至 4,294,967,295。无效配置会使启动报错。迁移后，每个接口独立计算。管理员可覆盖为每窗口 1 至 1,000,000 次，窗口为 1 至 3,600 秒。规则写入 PostgreSQL 并校验版本。迁移授予内置管理员管理限流的权限，并推进其角色版本。已有客户端提交角色修改时可以省略这项新增权限，服务端会为内置管理员保留。更新或恢复默认后，该接口从新规则版本的窗口重新计数。

多实例部署须共用 PostgreSQL、Redis、`RATE_LIMIT_NAMESPACE` 及相同的部署默认值。Redis 以自身时钟对齐固定窗口，在同一次原子操作中检查和增加计数。升级时先应用数据库迁移，再统一更新同一部署的服务实例。默认每个用户无个人额度。运营管理员可在「限流配置 → 个人额度」按用户 ID 查询、设置或移除个人额度。个人和接口规则共用 `RateLimitService.GetRule`、`SetRule`，每次选择一个目标。规则配置存入 `admin_personal_limits`，移除后保留版本。个人额度只按未过期且存在的服务端会话关联用户计算，同一用户的多个会话共用跨接口计数。携带会话 Cookie 且被浏览器 Fetch Metadata 明确标为跨源的请求只计接口额度，并在进入会话业务前被拒绝。没有该元数据的旧客户端继续按原会话规则处理。

Redis 在同一次脚本中读取两个窗口，通过两层检查才扣减。任一层不足时不扣减另一层。JSON 和 Protobuf 超限均返回 `42901`、`Retry-After` 和作用域 `ENDPOINT`、`PERSONAL` 或 `BOTH`。两层都超限时返回较长的剩余等待时间。Web 按作用域显示提示，个人等待状态随当前失败请求保留。

## 本地验证

从工作区根目录执行。

```sh
make fmt
cargo test --locked --workspace --all-features
make test-guards
```

按[服务端进程和数据库](agents/verification.md#服务端进程和数据库)构建候选并取得可执行文件路径。JSON/PB 进程测试使用内存驱动和模拟身份。检查真实 Redis 会话时给 `smoke.py` 提供隔离的测试 `REDIS_URL`。使用 PostgreSQL 验证迁移及并发时先读 [pg_concurrency.py](../apps/server/tests/pg_concurrency.py) 的环境和隔离约定。

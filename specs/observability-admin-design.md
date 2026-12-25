# WearBase 原生系统监控与 Traceway 集成方案

**状态：原生页面与管理接口已在本地接入。** 本文保留第二版设计和验收目标，实际能力、默认关闭项和回归入口见[操作说明](../docs/observability-admin.md)。[评审记录](./observability-admin-review.md)保留实施前的风险判断。部署、真实通知和容量目标均不由本地功能验收推断。

## 1. 使用目标与边界

管理员通过 WearBase 企业登录进入「系统监控」，无需第二次登录。值班人员从总览发现某接口 P99 上升，进入接口详情，按同一时段打开采样请求，在瀑布图判断时间花在 PostgreSQL、Redis 还是出站 HTTP，再查该次请求的脱敏日志。仅当明确关联且具备权限时进入故障事件，沿用原有人工审批。

- 复用管理 Web、Rust 模块化单体、现有授权、审计和限流。浏览器只访问 WearBase 同源 API，无 iframe、Traceway Cookie、通用查询代理和新登录入口。
- Traceway 独立升级、存储、备份和保留数据。后台不复制遥测明细到业务库，不直连 Traceway 内部数据库。保留现有运维访问路径，收紧已有网络入口须另行核对和授权。
- 保留企业微信由本机 DSH 投递、独立 HTTPS 探活、故障通知逐修订确认、人工审批与隔离验证。此次不扩展群聊读取日志、源码和链路的能力，不启用真实通知或新 AI 任务。
- 本期包括八个页面及告警规则闭环。设备、小程序、App 等只展示实际接入的接口。没有对应业务数据时明确显示空态。

## 2. 基线和依赖证据

基线为本地 `dev` 的 `5d5505c8` 加工作区内的模块化重构和遥测改动。后续实施应锁定整套候选，不能只按提交号推断已具备这些功能。

| 现有证据 | 可复用 | 仍需交付或验证 |
| --- | --- | --- |
| [指标读取](../apps/server/src/infrastructure/integrations/traceway/query.rs) | 指标批量查询、服务和环境过滤、5/15/60 分钟、按目录每页 25 项、P95/P99 | 现有整窗聚合没有趋势点。补 P50、时序、稳定排序、全局排行、截断处理 |
| [请求采集](../apps/server/src/infrastructure/integrations/traceway/signals.rs) 与 [数据库追踪](../apps/server/src/infrastructure/integrations/traceway/signals/datastore.rs) | SERVER、出站 HTTP、SQL 和 Redis CLIENT Span，日志与请求 ID，按信号启用 | 查询侧授权、检索、图转换与降级。没有原始 SQL、Redis 键值、全量异常文本 |
| [依赖探测](../apps/server/src/infrastructure/integrations/traceway/probe.rs) | PG 当前库、Redis 实例探测和部分统计 | 与业务 Span 的时长、实际覆盖率分开展示。共享实例数据单独授权 |
| [本地日志和链路回读](../apps/server/tests/traceway_signals_live.py) 与 [数据库回读](../apps/server/tests/traceway_datastores.py) | 临时项目验证过日志和整链读取，含 SQL 与 Redis 子节点 | 这些测试使用临时注册身份，未证明目标只读凭据可用。未验证目标版本的所有搜索、排序、时间桶和隔离行为 |
| [故障页](../apps/web/src/pages/IncidentEvents.tsx) 与 [服务端](../apps/server/src/modules/incident/service.rs) | 故障列表、详情、状态、人工复核与审批 | 现有选中事件只保存在组件状态。增加可恢复的详情链接和按请求 ID 的受控关联查询 |
| [现有导航](../apps/web/src/adminNavigation.ts) 与 [鉴权约定](../docs/agents/authentication.md) | 权限、会话、API 资源、菜单覆盖和深链接 | 增加监控分组、权限字典、角色授权、RPC 清单、生成物和升级验证 |

## 3. 系统结构和责任

```mermaid
flowchart TB
  Web["Astryx 系统监控"] -->|"同源 JSON"| Gate["WearBase v1 鉴权、额度和审计"]
  Gate --> Obs["observability 查询与规则"]
  Gate --> Inc["incident 故障与审批"]
  Obs --> Read["按项目隔离的 Traceway 读取适配器"]
  Agent["本机 DSH 指标工具"] -->|"只读 WSS"| Metrics["共享指标用例"]
  Obs --> Metrics --> Read
  Read -->|"固定路径、只读凭据"| TW["独立 Traceway"]
  Export["HTTP、SQL、Redis、应用事件"] -->|"OTLP 写入"| TW
  Export -->|"独立故障采集"| Inc
  Obs -->|"规则与状态"| PG["WearBase PostgreSQL"]
  Obs -->|"阈值变化"| Notify["独立告警通知队列"]
  Inc -->|"故障状态修订"| Outbox["现有故障通知队列"]
  Outbox --> DSH["本机 DSH 通知进程"]
  Notify --> DSH
  DSH --> WeCom["指定企业微信群"]
```

- 服务端在 `apps/server/src/modules/observability/` 注册模块。入口 `mod.rs`，`handler.rs` 处理协议，`service.rs` 做授权与编排，`domain.rs` 定义窗口、筛选、结果和规则，`repository.rs` 管理本模块的规则与状态，`evaluator.rs` 负责评估。同步模块指引、[架构表](../docs/architecture.md)与边界检查。跨模块调用公开用例，禁止访问其他模块私有仓储。
- 在现有 `infrastructure/integrations/traceway/` 扩展按信号划分的读取适配器。把 WSS 的指标计算从帧解析与 JSON 输出中分离，Web 和 Agent 共享类型化结果。保留 WSS 默认 business、原窗口、分页、错误与 16 KiB 帧上限。两条入口单独授权。
- Web 在 `apps/web/src/pages/observability/` 复用页面头、浅绿主题、表格工具栏、分页、抽屉、状态组件和会话查询键。图表先核实已有能力，再决定是否引入依赖。图表同时提供可读表格、键盘选择和非颜色状态标识。
- 入站追踪、故障入库、查询读取三条路径独立。Traceway 中断时仍可登录、查审计、处理已有故障，规则评估展示采集异常。禁止在业务事务中等待 Traceway。

## 4. 原生导航和权限

建议分组名「系统监控」，路径根 `/admin/monitor`。下表路径均相对 `/admin`。每个页面还需要对应 RPC 范围。无子页面权限时隐藏分组，根路径进入首个有权限的页面。

| 页面 | 路径 | 权限 | 用户可执行的操作 |
| --- | --- | --- | --- |
| 监控总览 | `monitor/overview` | `observability:dashboard:read` | 服务请求量、QPS、P50/P95/P99、4xx、5xx、错误率与最近数据时间。其余卡片按独立权限请求 |
| 接口监控 | `monitor/endpoints` | `observability:metrics:read` | 按调用端、RPC、状态和时间查看排行、趋势、样本数，打开接口抽屉或相关链路 |
| 调用链追踪 | `monitor/traces` | `observability:traces:read` | 按请求 ID、Trace ID、接口、耗时、状态查找，打开瀑布图，查看允许的节点属性 |
| 日志检索 | `monitor/logs` | `observability:logs:read` | 按时间、级别、静态事件、模块、请求 ID 或 Trace ID 过滤，查看脱敏详情 |
| PostgreSQL | `monitor/postgres` | `observability:postgres:read` | 当前库探测延迟、失败率、平均连接、缓存命中、提交/回滚/死锁速率及慢操作样本 |
| Redis | `monitor/redis` | `observability:redis:read` | 探测、实例连接、内存、命中率、命令/淘汰速率，按命令查看慢操作样本 |
| 故障事件 | `monitor/incidents` | `audit:read` | 复用原列表、详情、状态和审核。审批另需 `role:permission:write` 和审核 RPC |
| 告警配置 | `monitor/alerts` | `observability:alerts:read` | 查看规则与生效状态。新建、修改和停启另需 `observability:alerts:manage` 及对应数据源权限 |

### 总览布局示意

```text
系统监控 / 监控总览                   [全服务 ▾] [近 15 分钟 ▾] [刷新]
最近一次成功查询时间                                   数据完整性
┌──────────┬──────────┬──────────┬──────────┬──────────┐
│ 请求量    │ QPS      │ P95      │ P99      │ 5xx 比例  │
├──────────┴──────────┴──────────┼──────────┴──────────┤
│ 请求趋势   4xx / 5xx / 请求总量  │ 耗时趋势 P50/P95/P99 │
├────────────────────────────────┼─────────────────────┤
│ 慢接口 Top 10                   │ 依赖与采集状态         │
│ RPC / 样本 / P95 / 错误率 / 明细  │ PostgreSQL / Redis    │
├────────────────────────────────┴─────────────────────┤
│ 最近故障   发生时间 / 摘要 / 状态 / 查看详情              │
└──────────────────────────────────────────────────────┘
```

图中为全权限布局。总览默认全服务，接口页可切换业务和管理等范围。范围筛选只影响 HTTP 图和排行。实例数据、全站故障单独标明作用域。仅有总览权限时，汇总区扩展到全宽。

### 联动和交互

1. 总览独立授权只提供全服务汇总。慢接口 Top 10 需指标权限，数据库、缓存、故障和告警卡片分别调用各自受保护的接口。无权时不请求、不显示数量、无占位链接。查看完整 SQL 或 Redis 子节点还需相应数据库权限，慢操作样本则同时需要链路权限。禁止通过父 Span 的字段、图例和计数间接暴露隐藏节点。
2. 保留 `/admin/audit` 审计列表。旧 `/admin/audit?tab=incidents` 及其书签兼容跳转到新页面，菜单只出现一次。新故障详情用 `?id=<事件ID>`，列表状态和翻页返回可恢复。既有隐藏和自定义菜单规则迁移时不得意外公开原来隐藏的入口。未开启新版时保留旧入口。
3. 时间选择器跨页固定同一 UTC 起止范围，默认近 15 分钟。点击趋势点缩小范围，详情抽屉暂停自动刷新，返回列表保留筛选、页和滚动位置。展示本地时间、时区、最后成功时间和刷新状态。只把非敏感枚举和时间写入 URL。原始查询输入不进地址栏、埋点或本机持久化。直接按 ID 查阅使用受保护的 POST。
4. 总览桌面布局为指标卡、趋势与排行、依赖和故障。窄屏改单列卡片，筛选放抽屉，链路用可折叠时间列表和全屏节点详情。表格给出状态、单位与样本数。覆盖加载、无流量、未接入、采样缺失、权限变化、数据过期、截断和上游失败。
5. 关联从告警或故障携带的请求 ID 和发生时间出发，定位候选 SERVER Span，校验服务、项目、时间和 ID 后再取详情。日志与链路可各自独立关闭。无请求 ID 的探测、重启事件只提供时间范围筛选。聚合故障只关联有证据的样本，不把同一分钟的其他请求当作原因。

## 5. 数据来源与统计口径

| 查询 | 处理规则 |
| --- | --- |
| HTTP | 全服务、业务、管理、小程序、App、设备、其他沿用目录分类。JSON 与 PB 同一 RPC 合计。QPS = 窗口请求量 ÷ 实际秒数。错误率 = 5xx ÷ 总请求，4xx 独列。没有请求时计数可为 0，耗时和错误率为空。数据缺失与 0 不等价 |
| 趋势和 Top 10 | 先取全窗聚合，再按时间桶单独请求序列。5/15/60 分钟，目标每图最多 60 点。P50/P95/P99 直接读取对应范围的分布聚合，禁止平均分位数。排行默认按 P95 降序、请求量降序、RPC 升序，零样本排除，小样本标注。全量合格分组排序后分页，截断时禁止显示“全局 Top 10” |
| 查询自身流量 | 新监控 RPC 在采集时独立分组，默认统计排除监控读流量。避免轮询产生慢接口排行、故障告警或链路递归。加载前验证新旧版本指标并存时的口径和 WSS 兼容性 |
| 调用链 | 以服务器 Span 为请求条目。使用 Trace ID、Span ID 和父 ID 建树，相对当前入口开始时间绘制。并行时长不累加。处理外部父节点、丢失节点、重复 ID、异常环、多入口及截断。异常结构不得无限递归。Trace ID 可由上游提供，不作为权限或唯一请求凭据 |
| 日志 | 只展示结构化允许字段，事件码如 `http.request.completed`、`totp.rejected`。禁止放行原始正文、堆栈、SQL、Redis 键值、认证材料和任意资源属性。上游返回的文本仅作纯文本渲染 |
| PG 与 Redis | 分开呈现探测值、实例统计、请求内已采样操作。慢操作按单个 CLIENT Span 耗时排序，标明“已采样”。真实 SQL 排行或请求内全量分位数需要另加数据源，禁止用探测延迟替代。Redis INFO 被拒时保留 PING，其余字段为空。PG 范围为当前库，Redis INFO 范围为共享实例，不归因到单个应用 |
| 指标完整性 | 严格检查单位、有限数、非负计数、分组截断和时间桶缺口。无可用时间戳时只显示查询时间，禁止声称数据刚采集。上游缺失、超时和指标过期均不得显示“健康” |

## 6. API 契约与上游适配

### 管理 v1

在 `proto/wearbase/admin/v1/observability.proto` 新增 `ObservabilityService`，同步 Rust 构建输入、Web 生成器、漂移检查、双路由、PB 派发、权限字典、角色可授权 RPC、[额度目录](../apps/server/src/modules/quota/domain.rs)和[菜单清单](../proto/admin-navigation-paths.txt)。使用 POST `/api/admin/v1/ObservabilityService/<方法>` 和 `/pb/admin/v1/ObservabilityService/<方法>`。管理 Web 仍只用同源 JSON。

| 拟新增 RPC | 核心请求 → 响应 | 权限后缀（沿用上表前缀） |
| --- | --- | --- |
| `GetOverview` | Window → HTTP 汇总、有限趋势、指标状态 | `dashboard:read` |
| `ListEndpoints` | Window、audience、rpc、sort、Page → 分页指标行、完整性与更新时间 | `metrics:read` |
| `GetEndpoint` | Window、audience、rpc → 全窗统计与分桶序列 | `metrics:read` |
| `ListTraces` | Window、requestId、traceId、rpc、minDurationMs、status、Page → 入口 Span 摘要、定位时间 | `traces:read` |
| `GetTrace` | traceId、rootSpanId、at → 授权节点列表、父子关系、相对耗时、完整性 | `traces:read`，附加节点按权限裁剪 |
| `ListLogs` | Window、severity、event、module、requestId、traceId、Page → 已投影的结构化日志行，详情在本页打开 | `logs:read` |
| `GetDependency` | Window、kind → 探测、统计序列、范围和缺失原因 | 按 kind 强制 `postgres:read` 或 `redis:read` |
| `ListSlowOperations` | Window、kind、operation、minDurationMs、Page → 采样明细与链路定位信息 | 对应依赖读权限与 `traces:read` |
| `ListAlertRules` | Page、状态、类型 → 规则摘要、生效版本、上次评估和当前状态 | `alerts:read` 且按数据源过滤 |
| `PreviewAlertRule` | Draft、expectedRevision → 变更差异、当前窗口试算、配置冲突，不发消息 | 规则读、管理与数据源权限 |
| `SaveAlertRule`、`SetAlertRuleEnabled` | Draft 或 id + enabled、expectedRevision、一次性确认凭据 → 新版本、启用状态 | 同上，复核当前权限，写审计 |

原 `AuditService/ListIncidents`、`GetIncident`、`ReviewIncident` 继续使用。在原列表请求追加可选的 requestId 精确过滤字段，保留原游标和权限。新增需要审计的方法须同步审计枚举、数据库约束和展示字典。旧客户端可忽略新增字段。明确区分查询请求自身的 `X-Request-Id` 和被查询的 `requestId`。

- Window 使用固定 `from`、`to`，UTC 左闭右开。首版限 5、15、60 分钟范围及其中的缩小范围，任意单次查询最多 60 分钟。历史可查范围受目标保留期与配置上限约束。过期与尚未到达分别提示。
- Page 默认 25、最大 50。指标按冻结窗口与确定性排序分页。上游只有页码时保留页码语义，锁定时间、排序、条件并按稳定标识去重，迟到数据提示刷新。禁止承诺上游没有提供的快照一致性。详情限制 500 个节点、深度 32，越界安全拒绝或标为不完整。
- 请求 ID 按项目格式校验，Trace ID 和 Span ID 分别校验 32、16 位非零小写十六进制。可选字段用 Proto3 optional 或明确枚举，64 位计数按现有 ProtoJSON 字符串处理。统一毫秒、秒、字节和百分比，禁止把缺失字段填成 0。
- 成功响应沿用 `{code,msg,data}` 与 PB 消息。数据块带 `source、window、queriedAt、lastSampleAt?、state、warnings[]`。建议状态 `OK / NO_DATA / NOT_CONFIGURED / STALE / PARTIAL`。权限不足不返回数据块。失败复用现有 40001、40101/40102、40302、40401、40901/40902、42901 和 50301。PB 失败遵守 [v1 契约](../docs/agents/api-contract.md)。上游认证失败映射到数据源不可用，不触发 WearBase 用户重新登录。

### 一次联查的数据流

1. `ListEndpoints` 固定窗口与业务范围，从完整分组返回接口行。选中 `IamService/ListUsers` 时，把原窗口和 RPC 带入 `GetEndpoint`、`ListTraces`。这一跳需要接口与链路两种权限。
2. `ListTraces` 每行返回 `traceId、rootSpanId、at、rpc、durationMs、httpStatus` 和可核实的 `requestId`。同一个 Trace ID 有多个入口时先让用户选择。详情请求只提交三个定位字段，服务端重新查证归属，不信任列表缓存。
3. `GetTrace` 返回 `nodes[]`，每项具有 `spanId、parentSpanId?、kind、operation、startOffsetMs、durationMs、outcome`，可选的数据库类型、出站上游别名和状态码来自白名单。优先从已授权摘要构图。需要补读节点时新增 `GetSpan`，沿用整链校验且要求节点属于该入口，禁止通用属性访问。
4. `ListLogs` 使用同一时间和请求 ID 过滤，必要时用 Trace ID 缩小范围。无权查看日志时不预取。按请求 ID 跳转故障时要验证审计权限；找不到事件时明确显示“该请求没有关联故障”，不自动建单。

### Traceway 端点与验证顺序

候选端点依据上游[路由注册](https://github.com/tracewayapp/traceway/blob/main/backend/app/controllers/routes.go)、[链路控制器](https://github.com/tracewayapp/traceway/blob/main/backend/app/controllers/span_explorer.controller.go)和[日志控制器](https://github.com/tracewayapp/traceway/blob/main/backend/app/controllers/log.controller.go)。主线源码只能用于定位。项目已用[固定镜像](../apps/server/tests/traceway_live.py)做部分回读，目标环境的版本和访问权限仍待核实。

| 能力 | 仅服务端使用的路径 | 必须验证的条件 |
| --- | --- | --- |
| 指标 | `POST /api/metrics/query` | P50 支持、整窗与时间桶、分组上限、缺失点、服务与环境标签。P50 不支持时先验证可合并直方图，不能用平均值冒充 |
| 链路列表和慢操作 | `POST /api/spans/search` | SERVER / CLIENT 类型、名称、时间、属性精确过滤、持续时间单位、排序、稳定 ID 和分页上限 |
| 链路详情 | `GET /api/spans/traces/{traceId}?projectId=…&at=…` | 必须传定位时间，检查图状态和每个节点的项目及服务归属。不能直接转发上游整个 graph 或 projects |
| 节点信息 | `GET /api/spans/traces/{traceId}/spans/{spanId}/attributes` | 核对目标版本参数和允许属性。节点点击后按需获取，禁止抓取每个节点形成 N+1 |
| 日志 | `POST /api/logs` | 项目、服务、事件、级别、属性、时间与分页。禁止 wholeTrace 跨项目扩展、自由正则和任意字段透传 |

若目标版本不能按请求 ID 查询 Span，可在用户同时具备日志权限时从完成日志定位，用户无日志权限则不能代查。筛选或排行无法可靠实现的能力需要补适配并重新验收，禁止用当前页结果替代全局结果。每项在能力矩阵中记录版本、成功结构、拒绝行为、限制和替代路径。缺失核心能力时保留功能开关关闭。

## 7. 权限、隐私与容量

1. 读取复用 `WEARBASE_TRACEWAY_URL`、`WEARBASE_TRACEWAY_PROJECT_ID`、`WEARBASE_TRACEWAY_READ_TOKEN`、`OTEL_SERVICE_NAME` 和 `APP_ENV`，与 OTLP 写凭据分离。只接受服务端固定配置，沿用 TLS、DNS 校验、禁止重定向、禁止代理与自动重试。生产和测试使用独立项目、独立最小权限身份，验证撤销、轮换和到期。不得用个人管理员登录态给后台长期查询。
2. 任何身份先经 `wb_session`、业务权限、RPC 范围、接口和个人两层限流，再读缓存或查上游。严格校验项目、服务、环境及允许字段。链路返回中无法确认归属的节点丢弃，根节点无法确认则拒绝整图。若上游不带环境标签，必须通过专属项目及写入隔离证明单环境，否则关闭对应查询。拒绝伪造 URL、projectId、自定义过滤表达式和跨环境 ID。
3. 长查询在返回前重新验证会话、授权和资源范围，权限变更后不返回旧数据。详情、日志、链路和规则响应 `Cache-Control: no-store`。Web 按会话分区缓存，退出、切换账号、撤权或 403 清除旧结果并取消在途请求。跳转到关联资源须重新鉴权。
4. 角色迁移只添加权限字典和可授权资源，不给所有现有用户或 `audit:read` 自动追加读取权限。核对管理员固有授权、旧角色无限制 RPC 与空集合的不同语义、角色授予边界。保留已有故障和审批访问。新权限由有权管理员分配，回归已有账号与自定义菜单。
5. 审计规则写入、敏感详情访问、日志查询及拒绝，记录操作者、查询类别、窗口、结果规模、耗时、权限结论和本次请求 ID。默认不保存筛选原文或返回内容。普通汇总轮询只计数，不按刷新逐条生成业务审计。受审计操作在 `audit::execute` 内解码。规则变更沿用 Origin、CSRF、差异复核、事务内授权与防重放。动态验证码仍仅用于登录。
6. 建议读取预算为整次 5 秒，指标沿用 256 KiB，链路和日志按流读取、解压后初始上限 1 MiB。每实例最多 8 个浏览器上游请求、每用户 2 个，WSS 与故障派发保留独立容量。对全量趋势、排行和详情限制扇出，聚合结果按项目、环境、服务、过滤条件、权限范围、时间桶与版本缓存 15 秒，同键合并在途查询。仅缓存已校验汇总，禁止缓存凭据或未裁剪结果。
7. 总览建议 60 秒刷新，列表默认手动，后台标签页和抽屉暂停。不同卡片限并发排队，429 遵守 Retry-After，不自动重试写操作。默认额度不足时降低刷新频率并提示，不暗中放宽现有限流。Traceway 超时、无配置、上游 401/403、畸形、超限、部分失败均保留无关栏目和故障入口。

## 8. 告警配置和故障协作

**建议评审范围**：告警页面管理新增的阈值规则。现有 5xx、进程异常、依赖中断、DSH 站点不可达与人工审批的触发逻辑保持独立。未经确认不把规则编辑权限扩大成关闭既有通知、修改群机器人、审批补丁或自动执行的权限。

- 规则字段为名称、数据源、范围、可选 RPC、指标、窗口、比较符、阈值、最小样本、连续触发和恢复次数、启用状态、修订号。首批指标为 HTTP P95/P99、5xx 比例、PG/Redis 探测失败率和探测 P95。仅用可信全窗口指标，不按采样 Span 推断全量错误率。试算不写库、不发通知。
- 建议默认新建停用，每分钟评估上一个已结束的窗口，预留采集延迟。连续 3 次越限触发、连续 2 次正常恢复，按规则可配置。窗口有效但无流量或样本不足显示不足，数据缺失、过期、截断和查询异常显示未知。无有效证据不得新报正常或自动恢复活动告警。停用、编辑活动规则须先说明影响，终止旧版本时单独记录原因，不冒充自然恢复。
- 拟新增 PostgreSQL 表 `observability_alert_rules`（定义、修订、操作者）、`observability_alert_state`（规则版本、最后窗口、连续次数、状态、租约）和 `observability_alert_events`（变化 ID、规则版本、窗口、旧新状态、时间、投递与重试状态）。列表按状态和更新时间建索引，变化按规则、版本、窗口和变化类型唯一。业务写入与审计原子提交，评估事务按版本和窗口比较后更新状态与变化记录。多实例凭租约领取，过期可接管，禁止旧版本结果覆盖新规则。规则变更及历史按项目保留策略处理，未确认通知不得清理。
- 规则评估按相同数据源和窗口合并查询，独立预算与熔断，不占用用户会话或伪造管理员请求。生产使用现有 Rust 进程中的独立执行任务，内存模式只验证领域与页面，不声称具备持久投递能力。
- 阈值告警在告警页内保留独立历史，复用通知通道的确认与重试语义。协商新帧版本后才允许 DSH 接收阈值事件，旧客户端继续只接收原有故障。每次状态变化单独排队，同一规则按序确认，失败退避，结果不明补发标注“可能重复”。只发送脱敏摘要。新增推送开关默认关闭，规则启用与外部发送分开授权并在 UI 明示。阈值事件不写成待诊断故障，不自动触发 Codex。
- 现有故障继续按原修订推送。故障详情沿用原审批入口、基线、补丁摘要、预期修订和事务内复核。拒绝、失败、断线、重连不改变原有审批语义。无证据不得用链路推断故障已经恢复。

## 9. 实施顺序与发布回退

按依赖拆成可独立验证的工作项。以下为本地拆分建议，未发布工单。

| 顺序 | 工作包 | 前置 | 最小交付证据 |
| --- | --- | --- | --- |
| A | **第一步**。用现有固定镜像和两套隔离项目建立读取契约矩阵，核对目标版本与只读身份 | 无 | 上游五类路径的脱敏回读结果，两项目同一 Trace ID 反例，P50、趋势、截断及字段归属结论 |
| B | 模块、RPC、权限、菜单、功能开关与故障旧链接 | A 的权限与身份结论 | 管理 Web 与 JSON/PB 允许和拒绝一致，升级不丢旧角色与审批入口 |
| C | 共享指标读取、监控总览、接口详情与排行 | A、B | 实例统计与手工对照一致，WSS 原响应兼容，超过一页的全局排行正确 |
| D | 调用链、日志和故障关联 | A、B | 有真实请求的端到端瀑布图、日志和条件跳转，无权数据不可见 |
| E | PG/Redis 原生页、慢操作 | C、D | 并发请求、事务提交及回滚、Redis INFO 拒绝和采样缺失分别验证 |
| F | 告警编辑、评估、历史和通知兼容 | B、C，告警范围确认 | 写入幂等、审计、双实例接管、逐条通知、旧插件兼容及隔离投递测试 |
| G | 综合回归、容量和回退演练 | B–F | 验收矩阵逐项附证据，列出剩余限制。未通过项不得算作正式交付 |

发布建议采用三层独立开关，分别控制原生监控入口和新增 RPC、规则评估、阈值对外投递。默认关闭，不改变现有采集开关和已启用的通知。先添加兼容表和权限，再发布双协议服务端与 Web，单环境授权角色试用，核对后扩大。切换前记录目标版本、项目绑定、原角色、菜单、服务配置和回退构建。回退先停新增投递与评估，保留未确认队列和审计，关新入口恢复旧故障页，再按兼容性回退二进制。不删除数据、重置角色或切断旧通知。正式部署、共享环境变更和真实群通知均另行授权。

## 10. 验收清单

| 场景 | 验收标准 |
| --- | --- |
| 真实主路径 | 仅打开 WearBase，登录后总览 → 接口 → 一条真实请求 → SQL/Redis 瀑布图 → 脱敏日志。受控故障注入后以请求 ID 找到正确故障详情。选中范围和时间保持一致 |
| 权限与隔离 | 无权限、仅总览、仅指标、仅链路、仅日志、单依赖、审计只读、审批人员、规则管理员逐一验证。伪造路径、RPC、其他项目 ID、相同 Trace ID、无权子节点、跨账号缓存及请求中途撤权均不得泄漏 |
| 数值 | 5 分钟含 300 请求、12 个 4xx、3 个 5xx，显示 QPS 1、5xx 错误率 1%。用不等样本量验证整窗分位数，构造第 26 个接口最慢。测试零请求、时间边界、分组截断、延迟到达、实例重启与计数回绕 |
| 链路和日志 | JSON/PB 并发互不串链；可信出站重试各有子 Span；SQL 提交、拒绝回滚、Redis 失败与无采样可区分。相同 Trace ID 多入口只展示选中子树。敏感哨兵不得出现在浏览器响应、审计、导出、报错和本地持久化 |
| 依赖故障 | 无凭据、无读权限、过期、超时、限流、响应过大、INFO 受限、Traceway 停机，数据块单独降级，故障调查和原业务可用。无凭据不触发真实探测 |
| 告警 | 空库与升级、冲突写、重复确认、双进程竞争、旧版本评估迟到、窗口缺数、停启、触发与恢复、断线积压、回执未知和重启。每个变化一条记录，一次审批不能复用。模拟和真实投递分项报告 |
| Web | 在 1440、390、320 px 用独立测试数据逐一登录、切换筛选、翻页、打开详情、跳转与返回、保存和停启规则，分别验证允许和拒绝。读回服务端状态和审计。沿用浅绿 Astryx，检查键盘、窄屏、空态和过期响应不覆盖当前条件 |
| 容量 | 建议首轮基准为 20 个并发值班会话、60 秒刷新、持续 10 分钟。记录每次刷新上游调用数、缓存命中、P95、超时和普通业务基线。建议目标为预热后总览 P95 ≤ 2 秒，详情 ≤ 5 秒，业务 P95 增幅 ≤ 10%。这些是拟定目标，尚无实测结论 |

按[验证清单](../docs/agents/verification.md)执行 `make check-agent-sync test-guards`、Rust 构建/测试/lint、Web 生成/漂移/测试/构建和浏览器联调。涉及依赖另跑 `make audit`。保留 [Traceway 现有回放](../docs/agent-stream.md#本地验收)，新增上游查询契约、管理 API 和真实 UI 回放。真实数据库按[隔离规范](../docs/agents/database.md)核对并清理。分别报告模拟、隔离实例、远端 CI、测试环境、真实第三方的结果。验收范围以对应候选的实际回放结果为准。

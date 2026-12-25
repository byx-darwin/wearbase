# 管理后台系统监控

从 [系统监控](../apps/web/src/pages/monitor/Monitor.tsx) 进入 `/admin/monitor/overview`。监控页和原管理端共用企业登录、会话和权限。浏览器只访问同源 WearBase。Traceway 仍是独立的 OTLP 接收端和查询服务，Web 构建无需 Traceway 地址、账号或令牌。

## 接入条件

1. 使用包含 [告警数据表](../database/migrations/2026_01_29_000000_observability_alerts.rs) 和 [权限与审计迁移](../database/migrations/2026_01_30_000000_observability_grants.rs) 的服务端执行项目既有迁移。迁移为内置 admin 补齐八项权限并递增角色修订，保留已有账号、自定义角色和故障审批。自定义角色按职责分配权限和对应 RPC 范围。
2. 按[通道配置](agent-stream.md)在服务端设置固定的 `WEARBASE_TRACEWAY_URL`，配对设置 `WEARBASE_TRACEWAY_PROJECT_ID`、`WEARBASE_TRACEWAY_READ_TOKEN`，核对 `OTEL_SERVICE_NAME` 和 `APP_ENV`。读取凭据与写入凭据分离，限制到指定项目。没有读配置时接口返回 `not_configured`，不会用样例数据填充。
3. 若本服务也负责上报，另配置 `WEARBASE_TRACEWAY_WRITE_TOKEN`。按需启用 `WEARBASE_TRACEWAY_TRACES`、`WEARBASE_TRACEWAY_LOGS` 和 `WEARBASE_DEPENDENCY_METRICS`。同一套数据库仅由一台实例执行依赖探测。Redis 的 INFO 反映整台实例，缺少权限时部分指标为空。
4. 实测固定版本的 Traceway 链路搜索不携带环境标签。仅当确认项目专属于本服务和单一环境，写入方也已隔离时，才设 `WEARBASE_TRACEWAY_ISOLATED_PROJECT=true`。这个声明不会自动创建隔离。其余情况关闭链路、链路详情和慢操作读取，指标、日志仍按独立条件查询。
5. 构建并使用同一候选的 Web 和服务端。启动前检查项目和环境归属、迁移、管理员权限及原故障链接。规则评估与投递分别授权，默认关闭。停用评估和投递不会删除历史或已排队记录。版本回退要保留原数据、审计和队列；旧版本不会消费阈值消息。

## 从接口定位一次请求

| 页面路径（相对于 `/admin/monitor/`） | 数据与权限 |
| --- | --- |
| `overview` | `observability:dashboard:read`。全服务汇总，排行、依赖和故障卡片按各自权限加载。 |
| `endpoints` | `observability:metrics:read`。按调用端筛选，查看接口排行和单接口分布。分类汇总与全服务汇总分开授权。 |
| `traces` | `observability:traces:read`。按请求 ID 或 Trace ID 查采样入口，查看选定根节点下的瀑布图。数据库和缓存节点还要求对应依赖权限。 |
| `logs` | `observability:logs:read`。按窗口、级别、事件、请求和链路查白名单字段。无原始日志、SQL 参数或 Redis 键。 |
| `postgres`、`redis` | `observability:postgres:read` 或 `observability:redis:read`。区分探测时延和业务操作样本，慢操作另需链路权限。 |
| `incidents` | 沿用 `audit:read` 与原审批权限。关联查询按请求 ID 精确匹配，未匹配时不推测故障。 |
| `alerts` | `observability:alerts:read` 和对应数据源权限。试算、保存和启停还需 `observability:alerts:manage`，授权范围在写事务内复核。 |

[13 个 RPC](../proto/wearbase/admin/v1/observability.proto) 分别通过 `/api/admin/v1/ObservabilityService/` 和 `/pb/admin/v1/ObservabilityService/` 公开，共用接口和个人额度。无通用上游代理。时间范围使用 UTC RFC3339，最长 60 分钟。错误率为 5xx 请求数除以总请求数，4xx 单列。分位数使用完整窗口分布，趋势另按分钟取数。请求量排除监控查询自身。仅展示已注册且实际产生数据的接口。单个样本可能让平均值、P50、P95、P99 相等。

真实上游的搜索结果可能没有请求 ID 或精确 HTTP 状态，列表保留空值，详情再核对根节点属性。无样本、未采集、过期和部分数据不能推断为零故障。每实例限制 8 个后台读取、同一用户最多 2 路。相同汇总查询共享一次在途请求，只缓存成功结果，最长 15 秒。失败后新请求可立即重新读取。上游返回超过页大小或下一页超出偏移量上限时标为部分数据。链路、日志和慢操作按请求审计，保存操作者、方法、请求 ID、结果码及可解析的窗口、条数、耗时，拒绝时不保存筛选原文。已绑定会话因 RPC 范围受限被拒绝时也记录审计。跨站拦截、框架级拒绝和额度拒绝仍在业务审计之前处理。

分钟趋势按原始时间对齐。缺次数时保留该分钟的耗时和依赖统计，次数、QPS 和错误率留空。只有次数时不推算耗时。窗口内出现缺口通常标记为 `partial`，页面保留已核实的计数，告警将该窗口记为未知，重置连续计数，既不触发也不恢复。明确为零的次数与同时存在的耗时、非法分位数等矛盾数据仍会被拒绝。结束时间恰为整分钟时，HTTP 和依赖的汇总、趋势都排除下一分钟的直方图。

HTTP 全服务、调用端汇总和单接口查询同时读取耗时直方图的样本数。整窗与各分钟分别按时间核对请求数和耗时样本数。少采、多采、缺少样本数或各分钟样本数错位均不能用分位数已存在来证明数据完整。无法补齐时保留实际请求量、QPS 和错误计数，整窗与受影响分钟的耗时留空，返回 `partial`。排行榜按每个接口的整窗样本数核对，不按分钟推算。

HTTP 全服务和单接口查询有时会漏掉首分钟的耗时。例如从 20:17:16 开始查询，20:17:00 标记的直方图会被过滤。若仅首段有请求却完全缺少耗时，服务端最多额外发起两次查询，从 20:17:00 补查分钟趋势和整窗分布，共限时 1 秒。只有每分钟和整窗的请求数、4xx、5xx 与原查询一致，且耗时样本数逐项等于请求数、分位数齐全时才采用补查结果。QPS 仍按原始窗口时长计算。发现窗口外流量、样本数冲突、补查失败或超时，保留原始结果与 `partial` 提示。

监控总览的「慢接口排行」与接口监控的「接口排行」共用 `ListEndpoints`。排行按 RPC 核对整窗耗时样本数和请求数。只有耗时直方图、缺少请求计数的接口无法确认属于当前窗口，分页前将其排除，保留其他接口并返回 `partial`。所有匹配接口都缺计数时，返回空列表和 `partial`。明确为零的请求数与非空耗时同时出现、错误数超过请求数或分位数倒置，仍按上游数据异常处理。

窗口从分钟中途开始且已知请求数的接口缺少完整耗时时，最多补查一次按 RPC 分组的整窗分布，限时 1 秒。逐个接口核对请求量、4xx 和 5xx，只有计数未变、耗时样本数与请求数一致且耗时指标齐全时才补入。原本完整的接口保留原值，补查新增的接口不进入排行。若仍有接口样本数不符，该接口耗时留空，排行显示 `partial`。最后按 P95 降序排列再分页，QPS 始终按原始窗口时长计算。

PostgreSQL 和 Redis 每 10 秒探测一次。Traceway 按采样时间筛选计数，按分钟起点筛选耗时直方图。若查询从 19:40:37 开始，首段可能只有次数。若查询在 19:55:05 结束，末段的次数和耗时可能先后入库。整窗汇总完整、分钟合计与整窗一致且探测次数达到完整周期数时，允许被截断的首分钟只有次数。末段不足 10 秒时，允许只有完整的耗时指标，或只有一次探测且耗时全部未到。缺失值保持为空。

即使每分钟都返回了耗时，仍须核对整窗和每个分钟片段覆盖的完整探测周期。5 分钟通常需 30 次，每个完整分钟至少 6 次。某分钟少采不能用其他分钟多采抵消。服务刚启动、仅覆盖窗口一部分时也标记 `partial`，直到覆盖足够。后续采样恢复后用新窗口重新判断，不补造数据。

滑动窗口跨过探测时刻时，微小的采样时间偏移也可能让 5 分钟内只有 29 次探测。仅差一次且首段只有次数时，服务端核对每段的完整探测周期数。各段计数均与之相符时，最多补查一次窗口起点前 1 秒的探测计数，限时 1 秒。只有确认该段恰好一次探测才允许首段缺耗时。窗口外的探测不计入汇总或趋势。无法确认、分钟合计不符、中间缺整分钟、耗时字段只返回一部分或数据过期时仍提示异常。HTTP 指标不使用探测周期规则。

## 阈值告警

- 新建及编辑先试算并核对变更，确认凭据绑定会话、内容和修订，一次有效。保存后处于停用状态，启用需另行确认。操作不改变登录动态码要求。
- `WEARBASE_ALERT_EVALUATION_ENABLED=true` 在 SQL 存储和读取配置齐备时启动评估。按分钟计算，等候 20 秒采集延迟。评估器独立限流，按规则租约协调多进程。样本不足、缺失、过期或读取失败不会解除活动告警。变更和自然恢复独立记账。
- `WEARBASE_ALERT_DELIVERY_ENABLED=true` 还要求已有故障处理和独立通知凭据。此开关控制新触发及恢复入队和旧队列派发。通道未启用期间的变化只留历史，日后启用不会补发这些历史。只有支持[通知协议 v3](agent-stream.md#本机通知与探活) 的接收端消费阈值消息。开关状态不能证明接收端在线或群已收到。不会启动 AI 诊断。
- 每个规则独立排序。投递尝试有独立代数和租约，迟到回执不能覆盖新尝试。失败退避，结果不明时保留可能重复标志。运维排查时分别看历史、单条投递状态及故障通知积压。

## 本地回归

先按[验证清单](agents/verification.md)构建候选，按[数据库隔离要求](agents/database.md)准备专用空维护库和 Redis，显式提供 `WEARBASE_BINARY`、`WEARBASE_TEST_PG_ADMIN_URL`、`REDIS_URL` 和 psql。需要本机已有 [Traceway 固定镜像](../apps/server/tests/traceway_live.py)，不会拉取镜像。禁止连接共享实例。

```sh
make test-observability-live
npm --prefix apps/web run build
WEARBASE_MONITOR_BROWSER=1 make test-observability-live
```

- `make test-traceway-signals` 使用[本机模拟上游](../apps/server/tests/traceway_signals.py)验证搜索结果归属、筛选值、分页边界、失败请求合并及全窗与分钟桶一致性。
- [告警回放](../apps/server/tests/observability_alerts.py)用隔离 PostgreSQL、模拟上游和 WebSocket 接收端验证竞争、权限、回滚、退役接口停用及重发。
- [原生查询回放](../apps/server/tests/observability_live.py)用真实 Traceway 查询实际请求及依赖，等到完整窗口评估。另用受限角色验证 JSON、PB 的 RPC 拒绝审计、共享额度及跨站拦截。
- [浏览器回放](../apps/server/tests/observability_browser.cjs)需要本机 Chrome 和项目 Playwright，使用临时 SQL 会话，不走真实扫码。每种宽度均检查键盘展开趋势数据、链路与日志跳转，以及规则创建、启停与历史。可选 `WEARBASE_MONITOR_CAPTURE=1` 在仓库忽略的 `target/` 生成隔离数据截图。

隔离测试不会启动本机常驻 DSH 或发群消息。

# WearBase 原生系统监控方案评审

**评审结论：架构方向通过，建议先完成读取契约验证，再确定发布范围。** 当前可以确认统一入口与独立数据服务的可行性。尚不能承诺目标 Traceway 版本上的全部筛选、跨项目隔离或告警投递已通过。此次为对[设计稿](./observability-admin-design.md)、工作区源码及上游控制器的静态评审，无新增运行、部署或外部发送。

## 按风险排序的发现

严重度表示实施时的处理顺序。以下是设计风险与能力缺口，未认定当前线上存在漏洞。

| 优先级 | 位置、触发与影响 | 设计处理与验收条件 |
| --- | --- | --- |
| P0 | [上游 GetTrace](https://github.com/tracewayapp/traceway/blob/main/backend/app/controllers/span_explorer.controller.go) 按可读项目集合查图，[日志控制器](https://github.com/tracewayapp/traceway/blob/main/backend/app/controllers/log.controller.go)支持 wholeTrace。若后台透传结果，拥有多项目权限的服务身份可能带回其他项目。上游还可指定同一个 Trace ID | 专属项目和最小身份，禁止 wholeTrace，逐节点核对项目与服务。定位到可验证的本服务入口再取子树。用两个项目、同一 Trace ID、不同根和伪造父节点验收。归属不明返回无数据或拒绝，禁止跨项目展示 |
| P0 | [现有真实回读](../apps/server/tests/traceway_signals_live.py)使用临时注册身份。[Reader](../apps/server/src/infrastructure/integrations/traceway/query.rs)只实现指标查询。把回读成功当作正式读取授权，会导致上线后链路和日志不可用或迫使使用高权限凭据 | 对候选版本单独实测只读身份的每个端点，证明不能写配置、不能看其他项目、可撤销和轮换。无法取得合适身份时关停相关页面，不使用个人会话兜底 |
| P0 | [故障服务](../apps/server/src/modules/incident/service.rs)的详情包含诊断与补丁，审核要求两项权限。[角色授权](../apps/server/src/modules/iam/role_grants.rs)区分未限制与显式 RPC 集合。总览聚合、隐藏菜单和缓存都可能绕过数据边界 | 总览只返回自身数据。按目标重新授权，不透传补丁或原始节点。对只有监控权限、只有审计权限、RPC 被限及撤权会话做直调和在途回放。旧地址和角色升级单独验收 |
| P1 | [指标实现](../apps/server/src/infrastructure/integrations/traceway/query.rs)使用 wholeRange，按目录分页，无 P50。排序当前页、平均分位数或把截断当完整会误导排障 | 独立验证时间桶、全窗分位数与分组上限。用 26 个以上接口和偏斜样本做对照。缺少完整证据时明确显示不完整，不能发布虚假排行 |
| P1 | [依赖探针](../apps/server/src/infrastructure/integrations/traceway/probe.rs)和[数据库 Span](../apps/server/src/infrastructure/integrations/traceway/signals/datastore.rs)的统计对象不同。当前数据既没有 SQL 指纹也没有 Redis 参数，采样关闭后无执行明细 | 依赖页拆成探测、实例、已采样操作。无 INFO 时不填 0，成功回滚不计数据库故障。没有新增数据源前不承诺逐 SQL 模板排行 |
| P1 | [采集入口](../apps/server/src/infrastructure/integrations/traceway/export.rs)会统计注册的管理接口。监控页面自身被计入接口流量，刷新时可能污染全服务趋势，读取失败还可能反向制造故障风暴 | 明确区分监控查询与业务 RPC，默认排除自身流量。规则不监控自己的读取端点；同一上游故障去重。用只有看板轮询、无业务流量的窗口验证，保留独立的监控自身失败统计 |
| P1 | [故障表](../database/migrations/2026_01_25_000000_create_wearbase_incidents.rs)和[通知触发器](../database/migrations/2026_01_26_000000_queue_incident_notifications.rs)绑定故障状态。把阈值越限写入 pending 可能触发不必要的诊断，新增状态也可能让旧插件拒绝消息 | 新阈值规则独立持久化，投递协商版本，旧故障队列继续工作。模拟越限、连续恢复、无数据、回执丢失、旧客户端和禁用开关，确认不领取诊断、不合并通知 |
| P1 | [前端故障页](../apps/web/src/pages/IncidentEvents.tsx)以组件状态选择详情。[审计页面](../apps/web/src/pages/AuditEvents.tsx)以 tab 展示。直接删除旧入口将破坏书签和已保存的菜单可见性 | 复用详情和审批组件，保留旧 URL 别名、权限和关闭开关后的旧路由。验证隐藏菜单、直接链接、返回、重新登录、旧角色和三种宽度 |
| P2 | 同一故障会合并多次出现，日志与链路可以分别关闭。仅靠时间接近或同一 Trace ID 推断根因会错连 | 按请求 ID、时间和服务缩小范围；只能确认代表样本时注明。脱敏、过期和无证据时不自动跳到另一条记录 |

## 开工前的验证单

1. 锁定候选 Traceway 镜像摘要、部署方式和版本。只用隔离环境生成两项目、两环境、带与不带父链、缺字段与多入口样本。输出脱敏契约矩阵，不记录令牌或原始业务数据。
2. 逐项标记指标 P50、时间桶、按 RPC 分组、Span 搜索、属性读取、整链、日志过滤的结果为通过、需适配或不可用。核对时间、单位、分页和拒绝响应。所有能力都要用目标最小权限身份验证。
3. 先跑通一个真实闭环。通过 WearBase 角色访问 `IamService/ListUsers` 对应的指标、瀑布图、日志。另用无权角色直调 API，验证请求不会返回隐藏内容。这个闭环是首个开发切片，全量范围仍按设计稿验收。

## 需要业务确认的选择

| 选择 | 建议 | 取舍 |
| --- | --- | --- |
| 告警配置 | 支持新阈值规则、试算、停启和历史，新增真实投递默认关闭。保留现有 DSH 告警和审批语义 | 多一套规则评估与状态存储，可避免越限被当成补丁任务。若只需只读监控，可明确移除规则写入及评估工作包 |
| 数据库页面 | 先交付慢操作样本，保留禁止原始 SQL、键值和参数的边界 | 可以定位某次调用中的慢节点，无法按 SQL 模板跨请求聚合。需要此能力时另审查指纹生成、基数与数据保留 |
| 环境与角色 | 首版每套 WearBase 对应一个固定 Traceway 项目。按职责授予监控权限，故障沿用旧权限 | 无需共享跨环境读取身份。统一跨环境看板会增加授权、项目映射和访问审计需求 |

评审不授予代码实施、发布工单、部署、修改真实角色或群通知权限。后续以用户确认的范围为准。

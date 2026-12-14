# 本地 Agent 查询 WearBase 应用接口指标

## 目标

重点面向后续小程序、App、设备和其他业务 API。默认汇总全部业务接口，可按应用类型、单个接口查询，也可显式选择管理端或全服务。管理 RPC 全部归入管理端，注册数量由运行时路由表决定。应用尚未接入时，业务查询应为空，禁止用管理端或模拟流量填充。

## 操作示例

| 运维人员的提问 | Agent 发送的查询参数 |
| --- | --- |
| 最近 5 分钟，所有应用接口的 P99 是多少？ | `scope=summary`，默认 `audience=business` |
| 最近 15 分钟，小程序每个接口的错误率是多少？ | `scope=by_endpoint`、`audience=miniapp`、`window_minutes=15` |
| 最近一小时，设备同步接口有多少请求？ | `scope=endpoint`、`audience=device`、`endpoint=POST /device/v1/sync`、`window_minutes=60` |
| 当前全服务含管理后台的平均耗时是多少？ | `scope=summary`、`audience=all` |

下面的链路只涉及指标采集和只读查询。自然语言转查询参数由本地 Agent 负责。通过 [dsh-agent 插件](../apps/dsh-agent/README.md) 的 wearbase_metrics 工具使用。

```mermaid
sequenceDiagram
    participant A as 小程序、App、设备
    participant W as WearBase
    participant T as Traceway
    participant L as 本地 Agent
    A->>W: 业务 API
    W-->>A: 正常响应
    W->>T: 异步 OTLP 批量上报
    L->>W: WSS metrics_query
    W->>T: 固定项目和环境的只读批量查询
    T-->>W: 整窗聚合结果
    W-->>L: metrics_result 或 metrics_error
```

## 采集约定

- 在同一 Rust 服务的 Laravel 请求生命周期采集已注册的 `/api/`、`/pb/` 路由。服务端使用匹配后的路由模板，动态参数只保留占位符。同方法、同模板的 JSON 和 PB 合并。管理 v1 沿用 RPC 名及 session 别名。
- 业务接口用「HTTP 方法 + 去掉协议前缀的模板」命名。前缀后第一段 miniapp、app、device 分别对应小程序、App、设备，其余业务路由归 other。排除握手、版本、健康检查和未知路由。后续增加应用路由无需改管理端权限表。
- 异步增量上报 OTLP/HTTP。固定服务、环境、范围、类型、接口和状态分类，禁止原始路径、用户信息、请求参数和正文。默认关闭。统计全量请求，含 4xx 和 5xx。
- Traceway 存储并计算整窗直方图，读取时限定项目、服务和环境。服务端分开保管只读查询令牌、写入令牌和 Agent 凭据。重启可读历史数据，最近一次上报尚未入库时可能有延迟。

## 查询与返回

沿用已认证的 Volo WebSocket。每次使用独立 request_id（1 至 64 位 ASCII 字母、数字、下划线或连字符）。window_minutes 允许 5、15、60，默认 5。audience 默认 business，允许 miniapp、app、device、other、admin 和 all。scope 为 summary、by_endpoint 或 endpoint。明细按接口稳定排序分页，单接口只允许已注册名称。

```json
{"kind":"metrics_query","request_id":"q1","scope":"summary"}
{"kind":"metrics_query","request_id":"q2","scope":"by_endpoint","audience":"miniapp","window_minutes":15}
{"kind":"metrics_query","request_id":"q3","scope":"endpoint","audience":"device","endpoint":"POST /device/v1/sync"}
```

第三行是未来路由示例。成功帧 metrics_result 含来源 traceway、查询标识、范围、时间区间和 items。每行返回请求数、窗口平均 QPS、平均耗时、P95、P99（毫秒）、4xx 和 5xx 分别的数量与百分比。错误率为 5xx 除以总请求数乘 100。无样本时计数和 QPS 为零，百分比与延迟为 null。失败帧 metrics_error 提供稳定错误分类。连接只能读指标，不开放任意上游请求或远程命令。

### 返回样例与计算口径

以下仅示意接口格式，数据为构造值。一个窗口里 300 次请求，包含 12 次 4xx 和 3 次 5xx。

```json
{
  "kind": "metrics_result",
  "source": "traceway",
  "request_id": "q1",
  "scope": "summary",
  "audience": "business",
  "window_minutes": 5,
  "from": "2026-12-14T01:00:00Z",
  "to": "2026-12-14T01:05:00Z",
  "items": [{
    "requests": 300, "qps": 1.0,
    "avg_ms": 62.4, "p95_ms": 140.0, "p99_ms": 280.0,
    "errors_4xx": 12, "client_error_pct": 4.0,
    "errors_5xx": 3, "error_rate_pct": 1.0
  }],
  "next_offset": null
}
```

| 指标 | 口径 |
| --- | --- |
| 请求量、QPS | 窗口内完成的请求总数，除以整个窗口秒数得到平均 QPS。包含 4xx 和 5xx。 |
| 平均耗时、P95、P99 | 由 Traceway 汇总耗时直方图计算，秒转毫秒。P95 表示约 95% 的请求耗时不超过此值。看慢接口时同时核对样本量。 |
| 4xx、5xx 分布 | 各类分别返回次数和占总请求数的百分比。错误率默认只计 5xx。HTTP 200 内的业务错误码不计入 HTTP 5xx。 |
| 明细和单接口 | 每行额外返回 endpoint。按接口名排序，明细支持 offset 翻页，每页最多 25 条。全服务包含后台，默认业务集合为 miniapp、app、device、other。 |
| 无数据与故障 | 真实无请求时不生成百分位。无业务接口时明细为空。无配置、鉴权失败、超时或源数据无效返回错误，不能解释为零流量。 |

### 数据权限与部署

业务 API 保持原有授权。Agent 单独使用 [机器通道](../docs/agent-stream.md)，只允许固定参数。查询和写入凭据由服务端管理，禁止下发给客户端。每个部署固定一个 Traceway 项目和服务名，按 APP_ENV 隔离环境。多个同服务实例上报到同一项目，同一环境查询合并这些实例的数据。上报有批次延迟，进程重启不会清除已写入 Traceway 的历史。应用业务路由未接入时，测试样本只能作为接入验收证据。

## 评审结论

| 风险 | 决定与验收 |
| --- | --- |
| 高 · 业务接口遗漏 | 从管理 RPC 白名单切换为服务路由表和匹配模板。用测试专用动态业务路由验证参数归并、类型隔离及 JSON/PB 合并。管理请求不得改变业务结果。 |
| 高 · 分位数和均值错误 | 实测本机 DuckDB 镜像的 PromQL 路径返回 404，改用 [原生指标查询](https://github.com/tracewayapp/traceway/blob/main/backend/app/controllers/metric_query.controller.go) 的 wholeRange。对合并直方图算分位数与均值，禁止平均各接口或各分钟的统计值。 |
| 高 · 数据泄露或误报 | 只读固定查询，隔离项目、环境、服务，拒绝自由 URL、表达式、跨类型接口。缺配置、超时、异常值、截断与无流量分别处理。 |
| 中 · 查询拖慢连接 | 单次批量查询、每连接一个在途请求、超时 5 秒、响应上限 256 KiB、结果分页。慢查询期间心跳、探测和替换连接应继续工作。 |
| 中 · 验证边界 | 隔离 Traceway 真实写入并回读。模拟路由仅限测试。检查分布、重启、无数据、HTTP 错误与脱敏，区分测试样本与真实应用验收。 |

## PostgreSQL 和 Redis

以下为实际 WS 帧，插件以相同的 audience 和 scope 调用工具，自动生成 request_id。只允许 summary 和 5、15、60 分钟窗口。禁止查询任意主机、SQL、Redis 命令、原始键和日志。

```json
{"kind":"metrics_query","request_id":"pg-1","scope":"summary","audience":"postgres","window_minutes":15}
{"kind":"metrics_query","request_id":"redis-1","scope":"summary","audience":"redis","window_minutes":5}
```

| 指标 | 口径 |
| --- | --- |
| probes、failures、error_rate_pct | 整窗探测次数、失败次数和失败百分比，包含超时。没有样本时百分比为 null。 |
| avg_ms、p95_ms、p99_ms | 服务端只读探测耗时，含连接与驱动等待。业务接口耗时独立计算。 |
| connections_avg、cache_hit_pct | 连接数按采样均值。命中百分比按命中速率除以命中与未命中速率之和，分母为零时为 null。PG 为当前数据库共享缓冲命中，Redis 为实例键空间命中。 |
| commits_per_second、rollbacks_per_second、deadlocks_per_second | PG 的 pg_stat_database 当前库提交、回滚、死锁平均速率。 |
| memory_bytes_avg、commands_per_second、evictions_per_second | Redis 实例 used_memory 的平均值，命令和键淘汰平均速率。PING 成功但 INFO 不可用时缺项为 null。 |

每 10 秒采样，使用相邻两次成功读数的差和实际间隔求速率，对窗口内有效速率取平均。首次采样、失败后重新建基线、累计值回退时不补零。统计包含探测自身和同库或同 Redis 实例的其他流量。OTLP 计数与直方图可能分批到达，等待两个采样点及导出延迟后再判断有无数据。窗口中存在旧数据不表示当前仍在线。

应用凭据探测失败和恢复分别生成 `postgres.probe_failed`、`postgres.probe_recovered`、`redis.probe_failed`、`redis.probe_recovered`。状态变化与 HTTP 事件分队列，PG 不可写时在进程内重试。独立监控负责本机协议不可达与恢复，经本地磁盘补报，支持后台、WS 与脱敏企业微信通知。部署时需要分别配置本机监控端口和应用连接，远端数据库不能用本机端口状态代替。

## 实施工单

[父工单 #21](https://github.com/byx-darwin/wearbase/issues/21) · [上报 #22](https://github.com/byx-darwin/wearbase/issues/22) · [汇总查询 #23](https://github.com/byx-darwin/wearbase/issues/23) · [接口明细 #24](https://github.com/byx-darwin/wearbase/issues/24)

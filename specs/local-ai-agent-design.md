# WearBase · Volo WebSocket 与本地 AI Agent

[GitHub #25](https://github.com/byx-darwin/wearbase/issues/25) · [部署和回放](../docs/agent-stream.md) · [插件](../apps/dsh-agent/README.md) · [监控程序](../apps/monitor/README.md)

## 交付范围

交付一个可以从发现故障走到人工复核补丁、隔离验证和准备 MR 的系统。服务端仍是同一个 WearBase Rust 应用。本地插件运行在现有 dsh-agent 宿主，独立监控进程与 WearBase 分开启动。项目维护人决定是否推送、开 MR、合并与上线。真实企业微信投递、变更运行中的宿主及部署需要另行授权。

| 入口 | 使用者能做什么 |
| --- | --- |
| dsh-agent 工具 | 查询业务 API 的 QPS、平均耗时、P95、P99、4xx 和 5xx。默认排除后台，按小程序、App、设备或其他业务筛选。 |
| 后台事件列表 | 查看发生时间、版本、请求 ID、重复次数、当前状态、诊断结论和补丁。 |
| 后台审批 | 有权限的人员复核具体版本和补丁，逐笔验证后批准或拒绝。过期审批不能套用到另一份补丁。 |
| 企业微信 | 收到脱敏的故障、恢复和处理状态提醒，不发送令牌、完整诊断或源码。 |
| 本地验证产物 | 在隔离环境验证已经批准的差异，准备提交说明、MR 标题正文与测试报告。失败时保留原因，不自动上线。 |

## 系统与数据流

```mermaid
flowchart LR
    App[小程序 / App / 设备 / 其他 API] --> W[WearBase]
    W -->|异步 OTLP 指标| T[Traceway]
    W -->|5xx、panic、依赖状态变化| F[故障记录]
    F --> P
    W -->|独立通知 WebSocket| N[本机 DSH 通知插件]
    N -->|投递回执| W
    N -->|独立 HTTPS 探活| H[站点 /health]
    N -->|故障、恢复、处理状态| Q[企业微信群]
    W -->|只读 pg_stat_database| P
    W -->|PING 和 INFO 白名单字段| R[Redis]
    W -->|只读批量查询| T
    W <-->|事件和审批事务| P[(PostgreSQL)]
    D[dsh-agent 插件] <-->|WSS /api/v1/agent/stream| W
    D -->|只读诊断| AI[宿主 AI 任务]
    D -->|仅批准的差异| V[隔离验证及 MR 准备]
    B[管理 Web] <-->|JSON / PB 会话和逐笔确认| W
    M[独立监控进程] -->|探活和本机事件补报| W
    M --> L[(服务器 SQLite 补报队列)]
```

HTTP 与依赖探测的同一观测结果可同时进入指标和故障处理路径。故障事件不依赖 Traceway 查询和导出成功。入库后，通知与诊断各自订阅，任一连接离线不会阻塞另一条。Traceway 记录聚合指标，不负责通知或审批。

### 连接与权限

- 使用同一个 Volo HTTP/1.1 端口。Agent 主动连接，服务端检查原始 TCP 地址白名单及专用令牌摘要。拒绝 Cookie、Origin、URL 凭据和未启用通道。新连接接替旧连接，旧连接收到 4409 后停止抢占。
- 连接后发 `wearbase.ping`，Agent 以 `ack` 和 `result` 确认，正常每 30 秒心跳。探测、事件和指标分别用自己的 ID 关联。客户端不能下发 shell、指定代码库路径、任意查询 Traceway 或替人审批。
- 监控进程走仅限回环的 `/api/v1/monitor/`，使用独立 X-Monitor-Token。后台仍使用现有会话、Origin/CSRF、业务权限和 RPC 权限。诊断、通知、指标读取、监控与管理后台身份不能互换。
- 一个服务进程一个活动机器连接。多实例共享 PostgreSQL 的任务租约，网关入口固定到一个服务实例。服务端、宿主和监控凭据分别保管。

### 指标查询

[指标方案](agent-traceway-metrics-design.md)定义请求、路由分类、时间窗、返回字段和计算方法。Agent 只接收聚合值。示例问题为“最近 15 分钟设备 API 哪个接口 P99 最高，5xx 有多少”。服务端按实际匹配的模板归并动态路径。无业务流量时不得返回后台数据代替。

### 故障采集、投递与恢复

- 服务端记录已知 API 的 5xx 和 Rust panic，限定元数据为类别、受控路由模板或代码位置、请求 ID、部署版本、时间和次数。相同类型的连续错误短窗合并。禁止转发原始请求内容、堆栈中的凭据或任意日志文本。
- 进程退出后无法依赖本进程的 WebSocket，单独的监控服务检查 systemd 重启、进程存活、资源和数据库依赖，记录宕机和恢复。服务不可用时先在本机留存，恢复后按稳定事件 ID 补报。
- 服务器在 PostgreSQL 保存事件。以有时限的租约派发，超时或可重试失败后重新派发。确认帧只代表收到任务，完成帧必须关联当前事件。已完成回执不会重复执行，陈旧租约不得覆盖新结果。耗尽重试进入 failed。
- 只有本机 DSH 发送企微消息。通知确认绑定事件 ID 和修订号。它还独立请求站点 /health，连续三次失败报告本机视角的站点不可达，恢复后通知一次。服务端停机期间，本机探活不依赖 WebSocket。DSH 休眠或断网期间无法实时发送，每次事件修订都要独立保存并推送。重连后按修订顺序逐条补发，包括相邻的「已批准」与「验证中」。

### 诊断、批准与验证

```mermaid
stateDiagram-v2
  [*] --> pending
  pending --> diagnosing
  diagnosing --> diagnosed: 只给出诊断
  diagnosing --> awaiting_review: 提交诊断和差异
  awaiting_review --> rejected: 人工拒绝
  awaiting_review --> approved: 人工确认版本和摘要
  approved --> validating
  validating --> prepared: 验证通过并准备 MR
  diagnosing --> failed: 不可重试或超过上限
  validating --> failed: 验证失败或超过上限
```

1. `wearbase.incident` 的 payload_json 含 incident_id、category、summary、request_id、version、occurrences。宿主使用只读 AI 任务分析受控项目，返回 diagnosis、patch 和 base_commit。没有可用修改时仅返回诊断。
2. 服务端计算补丁 SHA-256，界面显示提交基线、差异和摘要。只有 awaiting_review 可以批准或拒绝。操作在事务内重新校验权限、版本、摘要和验证码并记录操作者。拒绝后不会生成验证任务。
3. `wearbase.validate` 仅针对已批准版本，携带原始补丁、基线和摘要。插件核对基线、摘要、路径和修改范围，在隔离副本按预定义策略运行检查，禁止从提示词或 WebSocket 拼装命令。成功返回 report、mr_title、mr_body。不得自动提交、推送、开远程 MR 或部署。
4. 失败回执含 retryable 和受控错误分类。验证环境不满足条件时失败关闭。日志不保存凭据，事件详情中的差异只对已授权人员和处理该任务的插件可见。

## 评审与验收

| 关键风险 | 验收证据 |
| --- | --- |
| 网关自身崩溃导致漏报 | 停掉独立测试服务，监控仍能发现宕机，恢复后补报。通知使用本地接收端。 |
| 断线或超时导致任务丢失 | 断开已收任务，恢复后可重领。重复完成只记录一次，旧回执不能修改新状态。 |
| 越权审核或补丁被替换 | 验证无权限、错误验证码、陈旧修订、摘要不符、重复审批、拒绝后再次申请均不会派发验证。 |
| AI 输出导致越界执行 | 恶意路径、任意命令、未经批准补丁和隔离环境缺失均失败。只允许预定义的验证动作。 |
| 只有演示链路 | 分开记录本地 Traceway 真读写、PostgreSQL 进程回放、实际 Web 和模拟宿主/通知测试。真实宿主、真实 AI、真实通知和线上环境另列执行状态。 |

# 本地 Agent 通道

本地程序主动建立 `GET /api/v1/agent/stream` 长连接。使用现有 HTTP/1.1 端口，公网入口使用 `wss://<后台域名>/api/v1/agent/stream`。支持双向连通探测、Traceway 指标读取、故障诊断和批准后的隔离验证。详见[完整设计](../specs/local-ai-agent-design.md)、[插件接入](../apps/dsh-agent/README.md)及[独立监控](../apps/monitor/README.md)。

## 桌面只读查询

独立入口 `GET /api/v1/agent/metrics` 仅支持 WSS 下的 `metrics_query` 与对应结果或错误。无需 Agent Kit 和仓库权限。连接无事件派发、探测任务和任务回执，不替换诊断连接。每进程最多 4 条只读连接，共享每 10 秒 30 帧窗口，空闲 30 秒或总时长 5 分钟关闭。部署时保留原诊断和监控路径的访问限制。专用凭据见[桌面预设](../apps/dsh-agent/README.md)。

## 启用与停用

| 服务端环境变量 | 含义 |
| --- | --- |
| `WEARBASE_NOTIFY_TOKEN_SHA256` | 本机 DSH 通知订阅专用。需要启用 OPS，摘要必须独立于诊断、只读指标和监控。 |
| `WEARBASE_METRICS_TOKEN_SHA256` | 只读入口专用，独立于诊断和监控。使用 X-Agent-Token 握手，沿用 TCP 对端白名单。未设置时入口关闭。 |
| `WEARBASE_AGENT_TOKEN_SHA256` | Agent 专用随机令牌原文的 SHA-256，编码为 64 个十六进制字符。计算时不附加换行。 |
| `WEARBASE_AGENT_ALLOWED_CIDRS` | 逗号分隔的 TCP 对端网段，如 `127.0.0.1/32,::1/128`。不接受前缀长度为零的网段。 |

未配置相应摘要的入口关闭，握手返回 404。启用机器入口必须同时配置白名单。由密钥管理器生成至少 32 字节随机数，编码为十六进制文本交给 Agent。对**编码后的文本**求摘要并交给服务端。不要把令牌写入 URL、配置样例、日志或命令行。换钥时更换摘要并重启服务，再让 Agent 用新令牌连接。停用时移除两项并重启。

- Agent 在握手时用唯一的 `X-Agent-Token` 头提交令牌，服务端接受 32 至 256 字节。该凭据只允许使用此通道，不享有管理 API 权限。请求不能携带 Origin、Cookie 或查询串。无效凭据返回 401，来源被拒绝返回 403，握手格式错误返回 400。排查时记录 `X-Request-Id`。
- [Nginx 示例](../deploy/nginx-wearbase.conf)默认只放行回环来源。反向代理部署时，在专用 location 的 `deny all` 前加入实际 Agent 出口网段的 `allow` 规则，服务端只放行可信代理的 TCP 地址，限制后端端口直连。服务端忽略转发头。发布前执行 `nginx -t`。
- 每个服务进程分别维护一条诊断连接和一条通知连接，两者互不替换。多实例时将此路径固定到一个实例。同类新连接升级成功后，旧连接收到 4409，旧 Agent 应停止重连。错误握手不替换现有连接。重启后重新建立连接，旧回执不跨连接复用。

## 双向连通测试

每帧是一个 UTF-8 JSON 文本对象，单帧与完整消息上限均为 16 KiB。以下示例每行表示一个消息，`<id>` 由服务端随机生成，每次探测不同。

1. 连接成功，服务端立即下发事件。

   ```json
   {"kind":"event","event_id":"<id>","event":{"event_id":"<id>","event_type":"wearbase.ping","source":"wearbase","payload_json":"{}","reply_required":true}}
   ```

2. Agent 先确认收到，再回报执行结果。成功时 `result_json` 是包含 `{"ok":true}` 的 JSON 字符串。

   ```json
   {"kind":"ack","event_id":"<id>"}
   {"kind":"result","event_id":"<id>","result_json":"{\"ok\":true}"}
   ```

   失败时以这一帧代替成功结果。错误信息限 1 至 512 字节且不能全为空白，避免填写隐私或凭据。

   ```json
   {"kind":"failed","event_id":"<id>","retryable":false,"error_message":"probe unavailable"}
   ```

3. 服务端对确认和最终结果各回复一次 `{"kind":"accepted","event_id":"<id>"}`。这表示收到了该帧。成功与失败分别记录为 `succeeded` 和 `failed`，通过请求 ID 和事件 ID 关联日志。相同阶段重复相同回执可取回确认。错误 ID、缺少确认、冲突结果或无效消息返回 `kind=error`，不推进状态。收到终态 5 分钟后发起下一次测试，`retryable` 不触发自动重试。
4. Agent 建议每 30 秒发送 `{"kind":"heartbeat"}`，服务端回复相同消息。探测发出后 45 秒内未完成，或连续 90 秒未收到有效业务消息，连接以 4408 关闭。心跳不延长探测期限。WebSocket Ping/Pong 不计业务心跳。连接异常中断后退避重连，等待新事件。

## 运行配置

机器通道、指标读写、依赖采集和事件处理分别启用。只在 WearBase 服务端注入以下设置。生产配置使用密钥管理器，切勿把只读或写入凭据发给插件。

| 变量 | 作用 |
| --- | --- |
| `WEARBASE_TRACEWAY_STAGING_LOOPBACK=true` | 仅限 staging，本机 TLS 代理须与 PUBLIC_ORIGIN 同域、使用大于 1023 的独立端口，读写强制固定到 127.0.0.1，仍验证证书。默认关闭。 |
| `WEARBASE_TRACEWAY_URL` | 默认要求域名，读写共用经校验的公网解析结果。固定 HTTPS origin，不含路径、凭据或查询参数。仅 testing 下允许回环 HTTP。 |
| `WEARBASE_TRACEWAY_WRITE_TOKEN` | 指定项目的 OTLP 写入令牌。增量批量上报至 `/api/otel/v1/metrics`。禁止同时注入全局 OTLP 头。 |
| `WEARBASE_TRACEWAY_PROJECT_ID`、`WEARBASE_TRACEWAY_READ_TOKEN` | 配对启用原生 `/api/metrics/query` Bearer 读取。用与写入不同的凭据并限制项目访问。 |
| `OTEL_SERVICE_NAME`、`APP_ENV` | 默认 wearbase-server、production。读写两端必须一致。SDK 导出周期可用 `OTEL_METRIC_EXPORT_INTERVAL` 按毫秒设置。 |
| `WEARBASE_DEPENDENCY_METRICS=true` | 需要 SQL，并启用故障采集或 Traceway 写入中的至少一项。每套数据库只在一台实例开启，避免重复探测。使用服务配置，每 10 秒独立采样 PostgreSQL 和 Redis，单次超时 3 秒。 |
| `WEARBASE_REDIS_PROBE_USER`、`WEARBASE_REDIS_PROBE_PASSWORD` | 可选，启用依赖采集时成对设置。独立账号仅授予 PING、INFO，不授予键访问。用户名 1–64 位，随机密码 32–256 位，均仅使用字母数字、下划线和短横线。沿用 REDIS_URL 的主机、端口和 TLS，使用 DB 0，连接串不带查询参数或片段。INFO 统计整台实例。未设置时使用原账号，INFO 不可用时仅返回探测结果。 |
| `WEARBASE_OPS_ENABLED=true` | 需 SQL、最新迁移、Agent 两项设置、独立的 `WEARBASE_MONITOR_TOKEN_SHA256`。开启事件采集、派发与回环补报接口。 |
| `APP_VERSION` | 生成补丁须填写部署产物对应的完整 Git 提交号（40 或 64 位十六进制）。标签、短提交号或无法确认的版本只允许诊断。 |

使用 [wearbase_metrics 查询示例](../specs/agent-traceway-metrics-design.md)。上报、读取可各自独立启用，未启用读取时返回 `not_configured`。请求按服务和环境汇总。即使 Agent 离线，采集仍可继续。监控进程不依赖 Traceway。

## 本机通知与探活

[企微智能机器人接入](../apps/dsh-agent/README.md#企业微信群只读查询和推送)在本机 DSH 内处理指定群的文字提问。指标通过独立的只读 WSS 请求，告警和探活共用 Kit 的定向企微发送接口。只读验证时保留原通知实例，切换后仅保留一个通知消费者。

[DSH 通知插件](../apps/dsh-agent/README.md#本机企微通知)主动连接 `/api/v1/agent/notifications`，按同一规则使用独立的 X-Agent-Token。Nginx 示例对公网返回 404，测试站经私有隧道直连回环端口。通知不使用管理会话、指标读取令牌或诊断令牌。

- 服务端逐条下发 `notification`，字段仅含 kind、id、revision、category、status 和 occurrences。每 20 秒发送 heartbeat，插件原帧回复。未确认的消息 90 秒后断开重投，心跳不能延长投递时限。
- 插件在握手中请求 `X-Notification-Version: 2`。新版服务端仅向请求该版本的通知订阅者发送 `notification_status`，包含待发送修订数 `pending`、最老排队秒数 `oldestSeconds` 和尚未确认的单条修订最大失败次数 `maxFailures`。在首条消息之前、每次回执后及空闲时约每 20 秒更新。统计和取出待发消息分别查询，统计只用于观察。
- 插件发送前写入本机尝试标记，企微成功后持久化已发送修订号，再发送 `notification_ack`。确认过的版本重投时只补回执。进程中断、回执超时或写盘失败后，如果只有尝试标记，下一次沿用相同的投递键，附加「上次投递结果未确认，本条可能重复」。允许重复以降低漏报风险。
- 收到新版队列状态后，插件对投递失败或格式正确但无法识别分类、状态的修订返回 `notification_nack`。两种回执均仅包含 kind、id、revision，必须精确匹配当前在途消息。失败的修订留在 PostgreSQL，等待 5 秒后重试，连续失败时等待时间翻倍，上限 300 秒。重连保留退避进度。旧版连接不发送队列状态或失败回执，失败后断线重试。网络中断未写入失败回执时，未确认修订仍然可重投。
- 首次入库和每次修订递增都在同一事务中向 `wearbase_incident_notifications` 写入一行。保存事件 ID、修订号、分类、状态、当时的次数、事件创建时间、入队时间、重试时间及失败次数。例行心跳、重复回执和同一故障的计数增加不产生新版本。
- 每个事件仅最早未确认的一版可以发送。不同事件在可投递的队头中按事件创建时间和 ID 排序，退避中的事件不阻塞其他事件。成功回执只删除对应行，确认当前最新版时才清除事件表的 `notify_pending`。一次正常的补丁审批流程依次推送「等待诊断」「诊断中」「等待审批」「已批准」「验证中」「已准备变更」。拒绝、失败和重试也按修订分别发送。通知连接不领取诊断任务，也不执行审批。
- 独立 HTTPS 探活与消息发送分开调度。连续三次失败及恢复时按序保存每次变化，未确认的记录跨重启保留。探活和事件共用机器人发送间隔，等待凭据和投递回执合计最多 25 秒，超时无法撤回已交给机器人的消息。
- 依赖状态通过有界队列提交，拥塞时每个探针保留最早未入队的变化和反向变化。若再次回到最早状态，则合并抖动并告警。后续采样继续尝试入队，进程退出时内存中的变化可能丢失。

[常驻诊断与群摘要](../apps/dsh-agent/README.md#常驻诊断与群摘要)通过本机私有目录共享受控分类。企微继续使用通知修订号确认投递。服务端通知帧不含模型输出、补丁或源码。该模式允许新事件在本机源码尚未同步时降级为仅事件诊断，不允许基线不符的补丁进入验证。

## 事件与审批

- 后台从「审计记录 → 故障事件」进入 `/admin/audit?tab=incidents`。JSON 和 PB 共用 AuditService 的 ListIncidents、GetIncident、ReviewIncident。前两项需要 `audit:read`，审批另需 `role:permission:write` 和逐笔 TOTP，各项均受 RPC 范围限制。核对差异、版本及摘要后再决定。
- `wearbase.incident` 与 `wearbase.validate` 沿用 ack、result 或 failed。每次尝试独立分配 ID，租约 600 秒，明确可重试失败后等 15 秒。诊断和验证各最多 3 次。回执绑定当前连接及任务，超时后重新派发。PostgreSQL 保存状态，重复相同结果不会重复推进流程。失败只保存受控分类。
- 插件将事件发生时记录的完整提交号与本地 HEAD 比对，忽略大小写。不一致时返回 `base_changed`。版本不明时，诊断标注「部署版本未确认」，补丁与基线留空。旧插件只返回诊断和不匹配的基线时，服务端保留诊断并清空基线。版本来自部署配置，发布方须确保其与实际构建产物一致。
- 服务端收到非空补丁时核对事件版本与 `base_commit`。人工批准前在事务内复核，不符时返回 HTTP 409（40902），不消耗本次验证码，仍可人工拒绝。领取历史已批准任务时在同一次数据库更新内检查版本。不符时不创建租约、不增加尝试次数，直接标记为 `failed` 并记录 `base_changed`，不下发验证任务。
- diagnosis、report、mr_body 分别上限 4096 字节，mr_title 180 字节，patch 8192 字节，转义后的整帧仍需满足 16 KiB。插件只修改一个已跟踪的受支持源文件。准备完成仅生成验证结果和 MR 材料，禁止自动推送和部署。
- 服务器监控仅以独立 `X-Monitor-Token` 调用回环 POST `/api/v1/monitor/ingest`。旧的通知轮询和确认 HTTP 路由已移除。
- HTTP 5xx 和 panic 按版本、分类、路由或位置及自然分钟合并。只对首次记录与状态变化发通知，重复计数不改变审批修订。进程队列有界，极端拥塞、突然断电或数据库持续不可用时可能丢失尚未落库的样本。独立监控使用自己的 SQLite 补报。详情包含源码，数据库备份和访问须按源码权限管理。

## 本地验收

执行 `make test-agent-stream`，使用临时目录、随机凭据、内存存储及回环端口。[模拟 Agent](../apps/server/tests/agent_socket.py)通过真实 Volo 进程完成握手、心跳、回执和连接替换。该检查不依赖真实 Agent、外部域名、PostgreSQL 或 Redis。

[传输与握手](../apps/server/src/http/handlers/agent.rs) · [机器身份与回执状态](../apps/server/src/service/agent.rs) · [进程测试](../apps/server/tests/smoke.py)

- `make test-dsh-agent test-monitor` 覆盖宿主接口、工具、权限、独立采样与本地模拟通知。插件依赖按自身锁文件安装。
- 按[数据库验收](agents/database.md)核实整套集群可丢弃。仅限回环的独立 PostgreSQL、Redis。按[验证清单](agents/verification.md)取得本轮二进制，通过环境设置 WEARBASE_BINARY、WEARBASE_TEST_PG_ADMIN_URL 和 REDIS_URL。禁止使用共享服务。
- `make test-agent-live` 需要本地 node:22-bookworm-slim 镜像。回放真实服务和插件，用临时仓库、模拟 AI 与测试身份验证审批和 MR 准备。设置 WEARBASE_TEST_MONITOR_DOCKER=1 可另启一次性 PG 和 Redis 实测无响应及恢复。
- `make test-traceway-live` 依赖[测试脚本](../apps/server/tests/traceway_live.py)固定摘要的本地 DuckDB 镜像，临时启动新实例，注册临时项目，验证 OTLP、业务隔离、两类依赖及插件 WS 查询。测试结束即停止该容器。

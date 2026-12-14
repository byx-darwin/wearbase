# WearBase 独立监控进程

[服务器监控](wearbase_monitor.py)负责探测、记录和补报本机事件。WearBase 进程退出或数据库暂时不可用时，监控将事件留在 SQLite。服务恢复后，监控将积压事件补报到回环接口。服务端入库后可分别向[本地 DSH](../dsh-agent/README.md)派发诊断任务和通知。只有 DSH 持有群机器人凭据并发送企微消息。诊断无需等待通知回执，Traceway 指标采集也独立运行。详见[整体方案](../../specs/local-ai-agent-design.md)。

服务端完全停机期间，依赖该服务 WebSocket 的事件要等服务恢复后才能送达。DSH 离线也会延迟群通知。监控程序不会直接向企业微信补发。

服务端校验 Host 时，设置 `WEARBASE_MONITOR_HOST` 为后台域名，不含协议、路径和端口。健康检查、版本读取和事件补报共用这个 Host 头，TCP 仍只连接 127.0.0.1。

## 本机离线验收

在仓库根目录运行 `make test-monitor`。测试只使用回环端口、临时凭据、独立 Python 进程和临时 SQLite 文件，覆盖服务停止与恢复、重启补报、丢失响应、无效回执、资源采样、systemd 状态和依赖协议。升级回归还验证监控不读取遗留的群机器人凭据、不发送或清除旧通知任务。

[进程联调](../server/tests/monitor_live.py)需要按[数据库验收](../../docs/agents/database.md)准备一次性 PostgreSQL 和 Redis，明确指定 127.0.0.1 及映射端口。维护库预检通过后，运行 `python3 -B apps/server/tests/monitor_live.py "$binary"`。脚本在隔离库中检查临时 Rust 进程停机、恢复和监控重启后的补报，验证原始事件 ID、版本和时间。另用两个 WebSocket 测试客户端分别接收通知和回传模拟诊断，验证未确认通知不阻塞诊断。此项不包含 DSH 宿主或真实企微投递。

依赖故障回放默认先检查隔离数据库和 Redis 的真实协议响应，再将**监控探针**临时指向已绑定且不监听的回环端口模拟拒绝连接。若本机已缓存 `postgres:15-alpine` 和 `redis:7-alpine`，可以用 `WEARBASE_TEST_MONITOR_DOCKER=1 python3 -B apps/server/tests/monitor_live.py "$binary"` 复验真实超时。该模式额外创建两个一次性容器，只暂停、恢复和移除这两个容器，不修改服务端连接目标。两种模式都检查离线落盘、重复探测去重、按原 ID 补报，以及四条事件的 WebSocket 确认与处理结果。

## 部署配置

需单独授权部署。使用 Linux、Python 3.9 及以上版本（含标准库 sqlite3）、支持 LoadCredential 的 systemd 和可靠的本地磁盘。每台主机一个监控实例。监控状态目录不可放在应用发布目录中。

1. 核对 [systemd 模板](../../deploy/wearbase-monitor.service) 中脚本路径和实际的 WearBase 服务名。脚本只需部署 `wearbase_monitor.py`。检查脚本和 unit 仅受部署人员控制。监控进程随系统启动，不依赖 WearBase unit 的存活。
2. 服务端使用 SQL 持久化，启用 `WEARBASE_OPS_ENABLED=true` 并配置独立的 Agent 摘要与网络白名单。通过密钥管理器生成独立的随机监控令牌，建议 32 个随机字节编码为 64 位小写十六进制。将令牌文本存到仅 root 可读的 `/etc/wearbase-monitor/monitor-token`，服务端仅接收该文本（不含换行）的 SHA-256 十六进制摘要 `WEARBASE_MONITOR_TOKEN_SHA256`。轮换时一起更新两端并重启。凭据原文不可写进命令、环境文件、仓库或日志。
3. 只在受信任的同一主机网络命名空间内运行这两个进程。监控直接访问 127.0.0.1，部署时确认本地端口属于目标服务，在反代拦截 `/api/v1/monitor/`，防止来自外网的请求经代理变为本机请求。令牌鉴别调用方，本机 HTTP 连接要求本机端口不被其他进程抢占。
4. 系统通过 `CREDENTIALS_DIRECTORY` 提供凭据副本，通过 `STATE_DIRECTORY` 提供仅监控进程可写的私有目录。手工隔离测试时目录权限为 0700，凭据为运行用户拥有的 0400 或 0600 常规文件。确保状态分区预留空间，监控进程故障和主机掉电需要外部监测。

非敏感配置通过 `/etc/wearbase-monitor/monitor.env` 覆盖。下表使用 systemd 模板默认值。

| 变量 | 默认值 | 含义 |
| --- | --- | --- |
| WEARBASE_MONITOR_PORT | 8080 | 回环 HTTP 端口，GET /health 返回 200 和 ok |
| WEARBASE_MONITOR_UNIT | wearbase.service | systemctl 观察的服务名，设为空只检查 HTTP |
| WEARBASE_MONITOR_REDIS_PORT | 6379 | 本机 Redis 端口，0 禁用 |
| WEARBASE_MONITOR_POSTGRES_PORT | 5432 | 本机 PostgreSQL 端口，0 禁用 |
| WEARBASE_MONITOR_INTERVAL | 10 | 探测间隔，1 到 3600 秒 |
| WEARBASE_MONITOR_DEPENDENCY_SAMPLES | 1 | PostgreSQL 和 Redis 各自连续观测到相同结果的次数，1 到 10，故障与恢复使用同一阈值 |
| WEARBASE_MONITOR_DISK_PATH | / | 需要监控的文件系统挂载点 |
| WEARBASE_MONITOR_CPU_PERCENT | 90 | 两次 /proc/stat 采样间主机 CPU 使用率阈值 |
| WEARBASE_MONITOR_MEMORY_PERCENT | 90 | 按 MemAvailable 计算的主机内存使用率阈值 |
| WEARBASE_MONITOR_DISK_PERCENT | 90 | 按文件系统已使用空间计算的磁盘使用率阈值 |

## PostgreSQL 与 Redis

| 观察位置 | 故障与恢复事件 | 观察范围 |
| --- | --- | --- |
| 独立进程 | `postgres.down`、`postgres.recovered` | 回环 PostgreSQL 是否响应 SSLRequest |
| 独立进程 | `redis.down`、`redis.recovered` | 回环 Redis 是否对 PING 返回完整 PONG 或 NOAUTH |
| WearBase 应用 | `postgres.probe_failed`、`postgres.probe_recovered` | 应用连接能否读取当前库的 pg_stat_database |
| WearBase 应用 | `redis.probe_failed`、`redis.probe_recovered` | 应用配置的 Redis 能否执行 PING。INFO 被拒绝时允许部分指标缺失 |

独立进程只判断本机协议响应，不使用数据库凭据。每个探针的响应等待上限为 2 秒。阈值设为 2 可过滤单次抖动，代价是持续异常和恢复会多等一轮。监控重启会重新计数，已确认状态与待投递事件保留在 SQLite。若使用远端数据库或仅接受专用 TLS 连接的端口，将对应本机端口设为 0。

应用探测需开启 `WEARBASE_DEPENDENCY_METRICS=true` 和 SQL 持久化。配置 Traceway 写入可导出指标，启用 `WEARBASE_OPS_ENABLED=true` 可记录故障和恢复，至少开启其中一项。同一次故障可能同时触发本机和应用探测，通知标题标明来源。只有应用探测失败时，请复核应用凭据、网络路径和读权限。故障排除后分别确认两种恢复。协议恢复不代表应用访问已恢复。Traceway 查询由服务端向 Agent 提供，监控进程不读取其凭据。

## 从服务器直发迁移

1. 先核对旧版私有状态目录和实际 unit，在切换前排空旧通知队列。可用只读 SQLite 查询 `SELECT lane, count(*) FROM queue GROUP BY lane` 检查数量，不打印消息正文。暂停旧监控后再确认 `local`、`remote` 和 `ack` 均为空，未完成的任务需先核对投递状态，避免丢失或重复通知。
2. 经授权将通知凭据转交本地 DSH，移除服务器 unit 及 drop-in 中旧的 `wecom-webhook` 凭据配置。服务器监控只保留 `monitor-token`。检查 DSH 独立通知连接和凭据，避免两个发送端同时运行。
3. 先更新服务端并核对通知入口，再重载 systemd 并启用新版监控。沿用原状态目录。旧 `ingest` 队列自动补报，旧通知任务和去重记录保留在原库，新版不会读取并投递这些通知，也不会清理它们。检查故障和恢复事件是否都能在 DSH 收到。

## 事件和补报

- 仅在状态变化时上报，首次确认异常也上报。服务异常退出按 systemd 的失败状态判断。两次采样之间已完成重启时，通过 InvocationID 或 NRestarts 变化发出重启提醒。采样间隔内发生且未留下状态变化的故障可能无法捕获。读取 systemd 失败时继续 HTTP 探测。
- 达到资源阈值时记录超限事件，低于阈值时记录恢复事件。
- `queue.db` 在 SQLite 事务内同时记录状态和待发送任务。监控事件使用稳定的 32 位小写十六进制 ID 通过 `/api/v1/monitor/ingest` 补报。监控只向固定的回环地址提交事件，不轮询通知，不代替 DSH 确认通知。
- 补报携带采样时的 Unix 秒数 `observed_at` 和服务版本 `version`。健康时从本机 `GET /api/version` 读取版本并保存。宕机时沿用上次记录，首次采样就离线、版本无效或检测到未知的新进程时标为 `unknown`。旧队列从摘要末尾的 UTC 时间恢复采样时刻，无法解析时使用接收时间，版本标为 `unknown`。
- 收到 HTTP 200 且 JSON 对象中的 `ok` 为布尔值 `true` 才删除对应补报任务。失败后以 2 秒起指数退避，最长 300 秒，保留同一 ID 按入队顺序重试。补报重试期间，独立采样线程继续记录本机状态。长期故障时检查磁盘容量和 systemd 日志。删除队列会同时丢失待补报事件和重复检测状态。

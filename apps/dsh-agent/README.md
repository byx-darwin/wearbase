# WearBase 本地 dsh-agent 插件

[完整方案](../../specs/local-ai-agent-design.md) · [通道契约](../../docs/agent-stream.md) · [Traceway 指标](../../specs/agent-traceway-metrics-design.md)

## DSH 桌面只读预设

DSH 0.3.0-rc.1、0.3.0-rc.2 和 0.3.0-rc.3 使用 `@wearbase/dsh-agent/reader`，只依赖宿主的 tools 和 credentials。安装本地包后，在 desktop Profile 启用 `wearbase-metrics-preset`，在「设置 → Agent 预设」选择「WearBase 只读指标」。原诊断服务默认关闭，不需要启用 Agent Kit、代码仓库或模型执行器。

使用宿主凭据服务保存 `WEARBASE_METRICS`，内容是含 url 和 token 的 JSON 对象。url 固定为受信站点的 `wss://<域名>/api/v1/agent/metrics`，token 是独立生成的 32 字节随机数的小写十六进制表示。服务端只接收该字符串的 SHA-256。不要将凭据写入 Profile 配置、聊天或日志。每次工具调用重新读取凭据，发起一次 WSS 查询后断开。诊断和监控凭据不可代用。

## 企业微信群只读查询和推送

在独立常驻的本机 DSH 环境安装 Agent Kit 0.3.0、企业微信 SDK 1.0.7 和本插件。使用适配宿主版本的 Kit 构建，旧开发依赖 0.2.0 只支持原有功能。DSH 0.3.0-rc.2 和 0.3.0-rc.3 使用 Cordis 4.2.0，dsh-atomic-write、dsh-typert-protocol 和 dsh-tools 与宿主同版本。先通过宿主兼容检查，避免用版本例外或启动第二条机器人长连接。

诊断和群通知都需要核对 Kit 自己的宿主版本声明。如果 Kit 0.3.0 源码仅声明到 `0.3.0-rc.2`，可在它的隔离构建副本应用 [rc.3 兼容补丁](compat/agent-kit-0.3.0-dsh-rc.3.patch)。在 WearBase 根目录将 `KIT_SRC` 指向该副本，确认包含 `admin/package.json` 后执行以下命令。

```sh
patch="$PWD/apps/dsh-agent/compat/agent-kit-0.3.0-dsh-rc.3.patch"
git -C "${KIT_SRC:?}" apply --check "$patch" && git -C "$KIT_SRC" apply "$patch"
```

补丁只为 Kit 的 `dsh-atomic-write`、`dsh-typert-protocol` 和 Kit Admin 的 `dsh-typert-protocol` 追加精确的 rc.3 声明，同步 Kit 锁文件。使用已兼容的构建时跳过。打包后分别用目标宿主检查 WearBase、Kit 和启用的 Kit Admin，确认诊断任务能注册、模拟企微冷启动补发能收到回执，再切换常驻实例。WearBase 的离线单测只检查本插件的声明和行为。

1. 在企微创建 API 长连接智能机器人，限定使用范围并加入目标内部测试群。为 Kit 的 wecom 服务设置 botId 与 secretRef，密钥由 DSH 凭据服务保管。只开启 wecom、notify 与 [wearbase-wecom](src/wecom.js)，不启动诊断和执行器。使用独立测试站的指标凭据。
2. 先在目标群 @机器人发送一次用于核对的消息。在 Kit 已交互群列表核对并固定唯一 chatId。配置 wearbase-wecom 的 chatId，先省略 notifier 做只读验证。该群所有能 @机器人的成员可读测试指标。插件不处理单聊、其他群或非文字消息。使用确定的只读指令，不把群消息提交给模型。
3. 在群中尝试「最近5分钟全服务 P95、P99 和错误率」「小程序 各接口 第1页」「管理端 接口 注册名」「PG 15分钟」「Redis 60分钟」。默认近 5 分钟业务接口，排除管理端。各接口每页 25 条，按服务端返回的注册名查单个接口。无数据时显示无样本或横线。HTTP 错误率取 5xx，依赖错误率取探测失败率。
4. 先核对群内回复和主动试发。确认后停旧通知实例，将下节 url、host、allowInsecure、healthUrl 和原 stateDir 放进 notifier，沿用通知凭据。本模式通过 ctx.notify 仅向固定企微群发送，不读取 Webhook。收到成功回执及消息 ID 后才保存进度。切回时先停新实例，避免双发。通过 ctx.get('wearbaseWecom').status() 检查通知连接与探活。

冷启动和重连期间，WearBase 通知连接可能先于企微认证就绪。群机器人每次投递前检查 `ctx.wecom.status().online`，离线时每 200 毫秒复查。认证等待与发送共用 25 秒限时，期间继续响应心跳和采集探活结果。等待认证超时会让服务端重试该版本，不会为未发送的新消息写入尝试标记。崩溃前已有尝试标记的消息仍会附上「本条可能重复」。

## 本机企微通知

独立加载 [@wearbase/dsh-agent/notifier](src/notifier.js)，只依赖 Cordis 的 credentials 服务。通知插件无需 Agent Kit、AI、Git 或 Docker。不要把它配置到每次聊天都会新建的会话中。每个环境只启动一个常驻实例。

- `url` 指向通知专用路径 `/api/v1/agent/notifications`。默认使用 WSS。使用 SSH 隧道时仅在 127.0.0.1 或 ::1 监听，可显式设置 `allowInsecure: true` 使用回环 ws。此时 `host` 可设为健康检查地址的主机名，供服务端验证 Host。
- `healthUrl` 是受信站点的 HTTPS `/health`。每 10 秒检查一次，要求 HTTP 200 和正文 `ok`。连续三次失败只报一次站点不可达，恢复后再报一次。DNS 或本机网络故障也可能导致检查失败。连接中断不会停止探活，进程退出或电脑休眠则暂停监测。
- 通知插件请求协议 3，保留旧版故障消息。仅服务端明确开启阈值投递后才会收到触发与恢复，按事件编号独立去重。故障队列统计不包含阈值事件，详见[管理后台系统监控](../../docs/observability-admin.md)。
- `stateDir` 是本机私有目录，权限 0700。按事件保存已确认修订号和在途尝试，探活队列保留所有未成功投递的变化。重启后结果不明的消息会自动补发并提示「可能重复」。切换主机时先停原实例，迁移状态再重连。机器人发送间隔至少 3.5 秒，消息内容只取预定义标签、截短编号、修订与计数或探活时间。
- 通过本机凭据服务注入 `WEARBASE_NOTIFY_TOKEN` 和 `WEARBASE_WECOM_WEBHOOK`。服务端只保存前者的 SHA-256 摘要。机器人地址须为企业微信官方 HTTPS 机器人发送地址。禁止在服务器上配置群机器人。接入和回执详见[通道契约](../../docs/agent-stream.md#本机通知与探活)。
- 检查 `ctx.get('wearbaseNotifier').status()` 或 Kit 的 `ctx.get('wearbaseWecom').status()`。先看 `socket`、`health`、`lastProbe` 和 `lastSent`，再看 `queueSampleAt` 对应的服务端样本。时间戳单位为毫秒，断线时样本可能过期，未收到样本时队列统计为空。
- `pending` 包括在途和等待重试的修订，`oldestSeconds` 是最老修订等待秒数，`maxFailures` 是当前队列单条修订的最大失败回执数。`consecutiveFailures` 记录本进程连续发送失败次数，任一成功发送后清零。`probePending` 和 `oldestProbeAt` 单列本机探活积压数与最早发生时间，队列为空时后者为 0。

## 常驻诊断与群摘要

本机诊断进程独立于聊天预设和企微连接。由用户级服务管理器在登录后启动 [channel](src/channel.js)，将 [createResident](src/resident.js) 作为 worker，复用已有通知进程的 [createNotifier](src/notifier.js)。同一测试站只保留一条诊断连接和一条通知连接。电脑休眠、退出登录或隧道不可用期间，服务端已持久化的事件在恢复连接后继续派发。

- 诊断端使用独立的机器凭据、只读 Codex 提供方和固定版本的私有仓库。通过 `run` 注入 Kit 的只读任务，通过 `context` 仅返回核对过的同版本证据。不要传入群消息、凭据、原始请求或原始日志。未匹配版本只做事件诊断，更新部署时同步核对本机源码基线。
- 两端将 `diagnosisDir` 指向同一份独立的 0700 目录。诊断端在回传前写入类型、判断、置信度与建议的枚举，通知端只在已诊断或等待审批时追加[固定中文摘要](src/brief.js)。文件缺失、字段无效或事件类型不符时照常发送原状态。完整诊断与补丁在后台复核。
- 已登录且具备审批权限的管理员通过 ReviewIncident 人工审批，无需再次输入动态码。只有经服务端派发的验证任务，且事件、基线和补丁摘要与本机记录一致，才能进入离线 Docker 验证。不得在群内批准、推送、合并或部署。
- 验收分别检查诊断握手与双回执、真实模型响应与后台详情、群消息送达修订、失败重试和重投去重。停用诊断前检查在途任务，保留缓存及审批证据，避免中断通知和探活。

## 接入现有宿主

通过宿主的受信本地插件安装流程加载 `@wearbase/dsh-agent`。包内 [patch.yml](patch.yml) 的服务和只读指标预设默认禁用。宿主用户需具备查看项目源码与事件的权限。由维护者为受限 Profile 启用服务和预设，勿把工具注册到公共对话。

- 开发锁文件使用 `@baoyx/dsh-agent-kit 0.2.0`、Cordis 4.0.4、DSH Tools 0.1.7-alpha.2。该 Kit 的协议依赖支持此版本，开发环境将 atomic-write 统一到同版本以匹配 Cordis。宿主提供 Kit、工具及 Schemastery，使用其他宿主版本前应在隔离 Profile 验证兼容性。
- Kit 绑定 `agentTasks`，要求名为 `codex` 的 provider 确实执行只读隔离。工具仅开放工作树内源码读取与搜索，关闭网络、命令执行、用户目录和密钥访问。只向获准处理项目代码的模型提供只读工作树。宿主权限及模型数据策略须由维护者核实，提示词本身无法提供隔离。
- 在 Kit 的 WearBase 设置卡录入以下配置。凭据仅在宿主密钥服务中写入，读取优先级为 credentials 服务、Kit 管理的凭据文件。只向服务器提供令牌摘要。测试回放使用独立环境变量。

| 设置 | 用法 |
| --- | --- |
| url | `wss://<已批准域名>/api/v1/agent/stream`。禁止 URL 凭据、参数、重定向和自签名绕过。 |
| allowInsecure | 默认关闭。仅回环调试可开启并使用 `ws://127.0.0.1` 或 `ws://[::1]`。 |
| host | 仅显式回环 ws 隧道可选择指定虚拟主机域名。不改连接目标。 |
| tokenEnv | 凭据引用名，默认 `WEARBASE_AGENT_TOKEN`。同一机器不同环境可追加大写字母数字后缀。 |
| repository | 独立、干净、可信 Git 仓库根目录的绝对路径。HEAD 应与被诊断的版本一致。 |
| stateDir | 独立私有目录的绝对路径，权限 0700，文件 0600。一个环境一份，只允许一个写入进程。 |
| image | 本机预先准备的离线验证镜像 ID，格式为 `sha256:` 加 64 个小写十六进制字符。未配置时仍可诊断，验证会失败。 |

Kit 的 workspaceDir 与 repository 和 stateDir 应彼此隔离，不使用符号链接或相互包含的目录。诊断调用 `ctx.agentTasks.run`。部署提交与 HEAD 匹配时，Kit 从干净的 HEAD 建立并保留独立任务工作树及本地分支。版本无法确认时，插件不请求挂载仓库，只提供事件信息。插件不会自动清理、提交或合并工作树。维护者按仓库清理流程核对修改、未跟踪文件、验收证据及仍在运行的任务后处理。保留对应事件的 stateDir 直至人工复核及重试窗口结束。丢失提案缓存会导致验证被拒绝。

## 使用

1. 连接后服务端下发探测。插件依次发送 ack、result，30 秒心跳。异常断线时取消本次连接的任务，等工作位释放后退避重连。4409 表示已被新连接替换，旧插件停止重连。配置或身份错误需修复后重启插件。
2. 在 WearBase 只读指标预设提问，例如“最近 15 分钟每个设备接口的 P99 和 5xx 错误率”。工具 `wearbase_metrics` 使用 `scope=by_endpoint, audience=device, window_minutes=15`。每页 25 项，以 next_offset 请求下一页。默认 business 排除后台，all 包含后台。一次仅支持一个查询，错误或空样本不替换为模拟数据。
3. 故障触发只读诊断，AI 限时 480 秒。诊断区分已观察的现象、证据和原因推断，列出置信依据、未确认信息、最小修复建议和验证方法。部署版本为完整 Git 提交号（40 或 64 位十六进制）时，必须与本地 HEAD 一致，否则返回 `base_changed`。短提交号、标签和未知版本只按事件给出排查建议，禁止生成或复用补丁。
   证据不足时返回空补丁。补丁仅允许修改单个已跟踪的 `apps/server/src/**/*.rs` 或 `apps/web/src/**/*.ts(x)` 文件，拒绝 Web 测试文件、重命名、路径越界、模式变化、二进制及符号链接仓库。诊断和补丁按 UTF-8 分别限 4096 和 8192 字节，整帧限 16 KiB。
4. 人工在后台核对部署版本、base_commit、差异和 SHA-256 后逐笔批准。服务端负责鉴权和审批，插件只接受原认证通道派发的 validate 任务，并核对本地事件原提案及提交。复用带基线的诊断或验证回执前，以及执行隔离验证前后，均复核 HEAD。重新派发时只复用同一镜像、同一验证命令下通过的结果，并核对验证记录、补丁文件和 MR 回执。镜像配置变更或证据不符时拒绝复用。批准前仅检查补丁能否应用到临时副本，绝不运行项目代码。审批前后均不会改动原仓库的文件或当前分支。
5. 每次验证以 `validation.json` 记录命令、耗时、基线和补丁摘要，以及成功或失败分类。容器测试成功后，在 `stateDir/<incident_id>/` 查看 `change.patch`、`COMMIT_EDITMSG`、`MR.md` 与含测试报告的 `prepared.json`。后台显示 MR 标题、正文与报告。实际提交、推送、创建远程 MR 和上线均留给维护者。插件只返回稳定失败分类，禁止回传原始模型错误和容器日志。

## PostgreSQL 和 Redis 指标

对话中可以询问“过去 15 分钟 PostgreSQL 探测失败率和死锁速率”或“最近 1 小时 Redis 内存占用与缓存命中率”。两者沿同一 WebSocket 查询 Traceway。参数分别为 `audience=postgres` 或 `audience=redis`，只支持 `scope=summary`，不传 endpoint、offset。时间窗与业务 API 相同，每次返回一行。

| 数据源 | 指标 |
| --- | --- |
| 两者共有 | 探测次数 probes、失败次数 failures、失败率 error_rate_pct、延迟 avg_ms / p95_ms / p99_ms、平均连接数 connections_avg、命中率 cache_hit_pct |
| PostgreSQL | 提交、回滚、死锁速率 commits_per_second / rollbacks_per_second / deadlocks_per_second |
| Redis | 平均内存字节数 memory_bytes_avg、命令和淘汰速率 commands_per_second / evictions_per_second |

插件不持有数据库凭据，没有 SQL 或 Redis 命令入口。探测失败率不代表业务请求的 5xx 占比。空样本按服务端结果展示。

## 离线验证镜像

由维护者在受信构建机上，使用对应基线的锁文件、审核过的基础镜像和依赖源，从仓库根目录手动构建。此步骤需要网络和独立授权。镜像不含项目源码，按锁文件变化重新构建。Dockerfile 使用官方 Rust 1.100.1 组件并按清单校验 SHA-256。只验证 Web 可在构建命令添加 `--target web-verify`。部署前核对本地镜像 ID 和宿主支持的架构，并用已知通过的样本检查容器内测试资源是否足够。

```sh
docker build -f apps/dsh-agent/verify.Dockerfile -t wearbase-verify:local .
docker image inspect --format '{{.Id}}' wearbase-verify:local
```

验证时只运行本地 ID，禁拉取、断网、无 capabilities、禁止提权、非 root、只读根文件系统和只读源码挂载。临时可写空间 4 GiB，内存 6 GiB，CPU 3 核，超时 480 秒。Rust 关闭增量编译并使用工具链自带的 LLVM 链接器。固定执行 `cargo test --workspace --all-features --locked --offline -j 2` 或 `npm --offline --prefix apps/web test && npm --offline --prefix apps/web run build`。验证失败、Docker 不可用、镜像缺失或摘要不符都不会生成成功报告。建议使用专用受限的 Docker 主机，在受信环境预先审查镜像、测试脚本及资源边界。

## 本地验证

在插件目录执行，使用 Node.js 22 或更高版本。普通测试不读取真实凭据、不启动宿主和真实 AI。Docker 额外测试使用本地已有的 Node 镜像及合成小项目，不代表完整 WearBase 镜像验收。

```sh
npm ci --ignore-scripts
npm run check
npm run test:docker
```

已启动隔离 WearBase 服务时，向回放子进程注入临时令牌环境变量 `WEARBASE_AGENT_TOKEN` 和 `WEARBASE_AGENT_URL`（完整回环 ws 地址），执行 `npm run replay`。默认确认探测双回执和一次汇总查询后退出，输出 `metrics_error not_configured` 只确认指标通道的未配置错误。

设置 `WEARBASE_REPLAY_DEPENDENCIES=1` 可依次查询业务、PostgreSQL 和 Redis 三组数据。此时未配置 Traceway 也视为失败。

设置 `WEARBASE_REPLAY_SECONDS` 为 1 至 3600 的整数可持续接收测试事件。使用独立测试服务和测试账号进行后台审批，保持回放进程运行至看到验证回执。此模式生成临时 Git 小仓库，模拟 AI 输出固定差异，并在本机已有的 `node:22-bookworm-slim` 中执行测试。测试程序可将 `WEARBASE_REPLAY_COMMIT_FILE` 设为私有临时目录内尚不存在的文件，读取回放写入的完整提交号作为测试事件的 version。使用标签只能验证诊断流程。回放退出时清理临时仓库，调用方负责清理提交号文件。

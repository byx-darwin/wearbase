# WearBase 变更验证清单

从仓库根目录执行。按实际改动选择下表各行，跨层改动合并检查。功能和修复按 [TDD](../tdd.md) 先复现失败，再验证修复和重构。缺少依赖时先确认已有工具和安装授权。

同一候选的重复检查可以复用，前提是提交、未提交输入、构建产物、参数、依赖、环境、覆盖和时效都匹配。保留必需门禁，补跑变化影响的检查。前置失败时标注受阻项，继续可独立执行的检查。缺工具、跳过和未通过单列。

只读评审可运行 `git diff --check`、`git diff --cached --check` 和 `make check-agent-sync`。提交钩子可能改写文件，见[使用说明](../pre-commit-usage.md)。

`make check-agent-sync` 检查共享入口、模块 `AGENTS.md`、项目内实际存在的 `AGENTS.override.md`、架构页、项目技能、Agent 指引和两个索引中的本地链接与标题。[文档索引](../index.md)须列出 `docs/` 和 `docs/agents/` 下的直属 Markdown 页面，[规格索引](../../specs/index.md)须列出 `specs/` 下的直属规格。索引自身和 README 除外。

[模块检查](../../scripts/check_module_boundaries.py)随 `make check-agent-sync` 执行，排除 Rust 注释和字面量后检查注册、旧目录、私有仓储、常见数据库导入及共享层对存储和通知模块的反向依赖。架构页须链接每个业务模块的 `mod.rs`。架构页和索引只计入实际使用的链接，未使用的引用定义仍检查目标是否有效。源码检查仅识别常见写法。跨模块 SQL、事务范围、实际权限和数据一致性仍须按[业务模块表](../architecture.md#业务模块)评审和回放。

| 改动范围 | 本地检查 |
| --- | --- |
| 仅文档、规格或 Agent 指引 | 检查内容、相对链接、索引和 `git diff --check`。改动 Agent 指引或技能时运行 `make check-agent-sync`，改动校验脚本或进程环境时运行 `make test-guards`，改动技能目录时再用技能校验器验证。无需 Rust 构建和测试。 |
| 客户端接入、会话、签名或敏感写入 | 按[鉴权验收](authentication.md#验收)选择对应客户端，核对凭据失效、越权拒绝、防重放与重复提交结果。 |
| Rust 源码、测试、示例、构建脚本、features、清单或生成代码 | `make build`、`make test`、`make lint`。测试使用锁文件，由 nextest 运行常规用例，Cargo 单独运行文档测试。lint 含 nightly 格式检查及全目标、全特性 pedantic Clippy。与 [CI](../../.github/workflows/build.yml) 对齐时再跑 `cargo build --locked --workspace --all-features`。 |
| Rust 依赖、锁文件、许可证、供应链或发布打包 | 本地和 CI 使用 `make audit` 运行 `cargo deny check`、`cargo audit` 和[供应链检查](../../scripts/check_cargo_vet.py)。仅当仓库没有 `supply-chain` 和工作区 vet 配置时，明确标记跳过 `cargo vet`。已配置时，工具缺失、配置损坏或检查失败都会阻止通过。 |
| [Astryx 管理平台](../../apps/web/src) | `npm --prefix apps/web test` 和 `npm --prefix apps/web run build`。[Vitest 初始化](../../apps/web/src/test/setup.ts)使用 MSW。构建含生成漂移检查、TypeScript 类型检查和 Vite 打包。CI 的 Web 测试与构建通过不能证明后端已联调。界面改动对照[原版页面](../../apps/web/astryx/src)，在管理平台复验。 |
| [Proto](../../proto/wearbase/admin/v1)、[共享菜单路径](../../proto/admin-navigation-paths.txt)或生成器 | 检查 [Rust 构建脚本](../../apps/server/build.rs)和 [Web 生成器](../../proto/gen-web-types.mjs)。运行 `npm --prefix apps/web run gen`，检查生成差异，再跑 Rust、Web 和双协议回放。单查漂移用 `npm --prefix apps/web run check:gen`。 |
| [原版页面的离线回归](../../apps/web/astryx/tests) | `npm --prefix apps/web run build:demo` 和 `npm --prefix apps/web run test:demo`。这组脚本使用 MSW 模拟接口，结果单列，不能替代管理平台联调。 |

## 服务端进程和数据库

从 Cargo 的构建结果读取本次候选的实际路径，兼容自定义构建目录。按[架构与测试映射](../architecture.md)从[进程测试](../../apps/server/tests)中选择脚本。普通 JSON、PB 和集成回放使用[白名单环境](../../apps/server/tests/replay_env.py)，显式选择内存业务存储和限流。在同一终端构建并回放。

```sh
binary=$(python3 - <<'PYTHON'
import json, subprocess
result = subprocess.check_output(
    ["cargo", "build", "--locked", "-p", "wearbase-server", "--message-format=json"],
    text=True,
)
[binary] = [m["executable"] for m in map(json.loads, result.splitlines())
            if m.get("executable") and m["target"]["name"] == "wearbase-server"]
print(binary)
PYTHON
) && python3 apps/server/tests/admin_api.py "$binary" &&
    python3 apps/server/tests/pb_api.py "$binary"
```

- [管理后台监控](../observability-admin.md)变更使用隔离 PostgreSQL、Redis 和本地固定 Traceway 镜像执行 `make test-observability-live`。浏览器联调先构建 Web，再设 `WEARBASE_MONITOR_BROWSER=1`。仅用测试会话，禁止真实通知。
- [Traceway 调用链和日志](../agent-stream.md#traceway-调用链和日志)改动运行 `WEARBASE_BINARY="$binary" make test-traceway-signals`，本地已有固定镜像时再运行 `WEARBASE_BINARY="$binary" make test-traceway-signals-live`。数据库子链路另需按[数据库验收](database.md)准备一次性 PostgreSQL 和 Redis，再运行 `WEARBASE_BINARY="$binary" make test-traceway-datastores test-traceway-datastores-live`。分开报告模拟接收和真实 Traceway 回读。
- 本地 Agent 改动运行 `make test-agent-stream`，按[通道契约](../agent-stream.md)检查拒绝握手、回执重放和连接替换。插件和独立监控分别运行 `make test-dsh-agent`、`make test-monitor`。CI 为这两项设置了独立任务，覆盖离线宿主和模拟通知。核实隔离 PostgreSQL、Redis、Docker 和候选路径后按同一文档运行 `make test-agent-live` 和 `make test-traceway-live`。
- 启动与会话选 `smoke.py`，文件边界选 `bounded_file.py`，存储与通知选 `integrations_api.py`，传入同一候选路径。
- 接口或中间件变更覆盖成功、拒绝和边界输入。核对 JSON 数字码及 `{code,msg,data?}`、PB 的 `google.rpc.Status` 首个详情 `wearbase.admin.v1.BusinessError`、HTTP 状态及适用的 `Allow`、`Retry-After`。涉及审计时比对 `X-Request-Id`。限流改动验证双协议共享额度、窗口到期和任一层拒绝时另一层不扣减。
- 迁移、并发、企业登录和 Redis 按[数据库验收](database.md)执行维护库预检、候选校验、升级测试与分渠道回放。空库结果和旧数据升级结果分开报告。
- `smoke.py` 在配置本机隔离 `REDIS_URL` 时验证 Redis 会话，未提供时使用内存会话。企业登录测试开关只启用模拟流程。真实扫码、OSS/COS 读写、短信和 SMTP 投递按授权单独验收。

## 浏览器与交付

涉及可见交互时在桌面和 320 px 宽度走查受影响路径，记录使用的入口、角色、操作和结果。涉及权限时同时检查页面入口与服务端拒绝，涉及登录时覆盖会话失效和重新登录。

按宽度分别记录查看和写操作。声明某个宽度完成批准、编辑或停用时，使用独立申请或账号在该宽度完成操作并核对持久化结果。仅切换视口查看详情不能证明写入覆盖。核对[实际用例](../../apps/web/astryx/tests-live/workspace.spec.ts)中各操作执行时的视口。

[管理平台联调套件](../../apps/web/astryx/tests-live)使用上面构建的候选、当前 Web 生产构建和已安装的 Playwright Chromium。按[本地启动脚本](../../apps/server/tests/web_live.py)为 1440、390、320 px 分别启动回环 Volo-HTTP 和 Vite 预览进程，设置匹配的代理目标与 `PUBLIC_ORIGIN`。每轮使用全新内存存储和模拟企业身份，禁止代理到共享后端。

```sh
npm --prefix apps/web run build
WEARBASE_BINARY="$binary" make test-web-live
```

每轮使用 API 登录、绑定验证器及提交申请，浏览器创建部门、查看详情、批准、编辑并停用用户。通过 API 读回审批结果和同一用户的状态。运行结束后清理临时进程与数据，截图按运行和宽度保存在 `apps/web/astryx/test-results/wearbase-live/`。内存读回只证明当前进程内的状态，数据库持久化另验。

分别列出平台 Vitest 模拟、原版 Playwright 离线回归、管理平台连接真实服务端的联调、外部服务验收。按受影响功能记录角色、实际操作或 RPC、数据来源及已通过、失败、未执行的结果。有跳过项时说明原因、影响及补验条件。远端检查标明实际提交，部署验收标明环境和版本。

## 结束检查

成功、失败或中断时，停止本轮进程和临时代理，清理自建账号、测试文件、容器和浏览器隔离数据。数据库按[资源清理](database.md#测试资源清理)处理。核对残留并保留脱敏证据。既有服务、用户会话、共享环境和常驻 DSH 进程不属于本轮临时资源。

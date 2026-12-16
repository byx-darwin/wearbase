# WearBase 管理平台与 Astryx

Astryx 是 WearBase 管理平台的界面与交互基础。日常开发从[平台入口](../apps/web/src/main.tsx)和[业务页面](../apps/web/src/pages)开始。涉及样式、布局或操作流程时，对照 [Astryx 原版实现](../apps/web/astryx/src)，将改动落实到接入 WearBase 服务端的页面。

模板基准为 2026-12-11 交接快照，SHA-256 为 `80c7c648b5a835959db37e55f81de343db27c1f94908d3b78aeb71e2784d28c3`。WearBase 基准为 `dev` 的 `24a3fe97`。本轮按确认移除了应用工作区、应用能力维护、按应用分配角色权限和应用级限额的交付要求。

## 启动与路由

从仓库根目录运行 `npm --prefix apps/web run dev` 启动管理平台。开发时 Vite 将同源 `/api` 转发至 `WEARBASE_ADMIN_API_TARGET`，默认 `http://127.0.0.1:8080`。服务端 `PUBLIC_ORIGIN` 应匹配浏览器地址。生产构建通过同源 `/api/admin/v1` 使用服务端会话 Cookie 和 CSRF 凭据。工作区由 `/admin` 进入，企业回调使用 `/login/callback`。此前的存储、短信、限流深链接可继续打开对应页面及标签。

[原版页面的离线环境](../apps/web/astryx/README.md)使用 MSW、测试账号和浏览器存储。从仓库根目录运行 `npm --prefix apps/web run dev:demo` 预览，或运行 `npm --prefix apps/web run test:demo` 回归。管理平台开发和预览端口为 `5173`、`4173`，原版为 `5174`、`4174`。均采用严格端口。管理平台的开发入口和发布产物均不注册 MSW Worker。若浏览器曾在相同来源运行旧版离线页面，使用干净的浏览器上下文，并检查无 Worker 和 `/api/mock/` 请求。

## 功能与接口对照

| 模板能力 | WearBase 实际接口与行为 |
| --- | --- |
| 工作台 | `AuthService.GetSession` 加载权限。按权限读取 `IamService.ListUsers/ListRoles` 和 `AuditService.ListEvents`。登录活动使用用户最近一次成功登录的时间。 |
| 人员和部门 | `IamService.ListUsers/UpdateUser` 查询及更新姓名、部门和启停状态。成功登录更新最后登录时间。停用在一次数据库事务内吊销会话，角色和企业身份保留。 `AccessService.ListDepartments/SaveDepartment` 维护层级和成员数，保护仍有引用的部门。 |
| 实例初始化和企业身份 | 部署管理员选定企业微信、钉钉或飞书并初始化首位管理员。 `AuthService.StartLogin/CompleteEnterpriseLogin` 处理企业授权与身份校验，验证器通过 `BeginTotpBinding/VerifyTotp` 完成首次绑定或后续登录。企业平台仍由部署配置选择。 |
| 开通和审批 | `AccessService.ListDepartments/Apply/GetApplication/ListApplications/Review` 使用企业核验凭证。已配置目录时可选部门，批准时写入新用户。审批列表可按状态、姓名或编号筛选，详情随列表展开。现有审批与角色分配守卫继续生效。 |
| 个人详情 | `AuthService.StartTotpReplacement/VerifyTotpReplacementIdentity/BeginTotpReplacement/ConfirmTotpReplacement` 对同一企业身份重验，核对旧动态码并确认新设备。 `ProfileService.GetEmail/SendEmailCode/ConfirmEmail` 经 SMTP 验证个人邮箱。当前 SMTP 使用既有测试通道与收件白名单。 |
| 角色和权限字典 | `IamService.ListRoles/ListPermissions/AssignRole/SetRolePermissions` 继续使用版本校验、变更预览、服务器权限上限、二次验证和审计。内置管理员可为角色限制可授予角色和实际 RPC；保存后受影响的人员重新登录。登录、退出、个人安全恢复及公共申请凭证继续使用各自的校验。 |
| 菜单规则和 API 资源 | `IamService.ListMenuRules/SaveMenuRule` 查询、保存和恢复内置菜单的名称、排序及导航可见性。保存使用版本校验并写入审计，菜单规则入口保留在主导航，直接访问页面仍须满足原授权。 `IamService.ListApiResources` 返回实际 JSON 和 Protobuf 入口及角色接口范围信息。 |
| 存储桶与命名位置 | `StorageService.ListProviders/GetTopology/SaveTopology` 管理支持的供应商、桶和位置。桶和位置均有稳定 ID，引用中的桶受删除保护。 `GetProviderConfig/SetProviderConfig` 维护同一供应商的连接凭据。首屏没有测试读写操作入口，既有受保护深链接仍可访问。 |
| 短信模板和验证码场景 | `NotificationService.ListProviders/ListTemplates/SaveTemplate/PreviewTemplate/ListSmsScenes/SaveSmsScene` 使用实际供应商、模板和持久化场景。场景绑定含单个 `code` 变量的国内短信模板，保存有效期、重发间隔和失败次数。 \`StartSmsSceneTest/VerifySmsSceneTest\` 供本地承运商夹具使用，记录摘要和尝试状态，校验成功后凭证立即失效。已有阿里云、腾讯云和 SMTP 连接及测试结果可查看。 |
| 审计与限流 | `AuditService.ListEvents` 按请求 ID 等条件查询真实审计。 `RateLimitService.ListRules/GetRule/SetDefaultRule/SetRule` 管理全局默认值、接口覆盖、恢复默认和个人额度。修改全局默认后，继承项重新计数，单接口覆盖及个人计数沿用现有窗口。JSON 和 Protobuf 共用 Redis 计数，个人额度由当前服务端会话识别。 |

角色权限编辑支持委派范围及已注册受保护 RPC 的调用范围，差异预览和逐笔 TOTP 覆盖两种配置。角色接口范围的设置会使受影响成员重新登录。

## 升级边界

升级时先记录当前版本，暂停测试实例与审计清理任务，备份隔离数据库，再运行新版迁移和服务。旧版无法识别新版写入的审计操作，不能在同一数据库上混跑旧、新服务。切换后的可用性探测应在业务写入前执行。若测试已经产生新版审计记录，回退程序前应核对数据兼容性。

## 验收范围

管理平台 Vitest 使用 MSW 模拟接口，原版 Playwright 使用离线数据。[管理平台浏览器联调](../apps/web/astryx/tests-live/workspace.spec.ts)通过本地 Volo-HTTP、Cookie 和 CSRF 验证工作台、部门、审批和用户管理。按[验证清单](agents/verification.md)启动套件，分别记录使用的身份夹具、存储驱动和实际覆盖的接口。数据库验收另用隔离的 PostgreSQL 和 Redis。

`make test-web-live` 为 1440、390、320 px 分别启动全新的本地实例。每个宽度独立创建部门，通过 API 提交申请，查看工作台和申请详情，再批准申请、修改姓名并停用账号。按申请 ID 读回审批状态，并按用户 ID 复核姓名、部门、角色和停用状态。

受控夹具用于复验企业身份协议和交互。实际扫码与回调白名单、真实 OSS/COS 读写、阿里云和腾讯云真机收件、正式 SMTP 投递仍需要各自的受控环境验收。

## 测试站部署记录

2026-12-11 将候选 `astryx-65f85f71c497` 更新到 [WearBase 测试站](https://admin.wear.sznc.top/login)。数据库应用了 16 项待执行迁移。服务和审计清理定时器均运行正常。编号对应的 Linux x86-64 产物 SHA-256 为 `1d779c279542cda727218d4526894aae5185d58070bbea21a462209c31fb2f04`。

公网 HTTPS 核对了版本、前端静态文件、企业回调路由、后台深链接及 JSON/PB 未登录响应。真实企业微信授权入口返回测试站 HTTPS 回调地址，并设置带有 Secure 和 HttpOnly 属性的 nonce Cookie。实际登录页在 Chromium 1440 px、320 px 宽度均通过走查。2026-12-12，管理员确认已通过企业微信登录进入后台。测试服核对到有效管理员会话、已有验证器绑定和近期成功登录记录。普通员工申请与审批待验，当时待审批列表为空。

本地最终验证包括 186 项 Rust 测试、290 项 Web 测试、39 项隔离 PostgreSQL/Redis 进程测试、19 项管理 HTTP 测试和 10 项集成 HTTP 测试。原模板快照通过 134 项离线演示回归。

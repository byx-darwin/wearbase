# WearBase 同源 HTTPS 部署

同一发布版本提供 Linux 服务端 `wearbase-server-<version>-<target>.tar.gz` 和后台 `wearbase-web-<version>.tar.gz`。下载后用同一版本的 `checksums.sha256` 校验选中的两个文件。

## 初始化服务端

1. 解包服务端，把 `wearbase-server` 放在服务工作目录。准备该环境专用的 PostgreSQL 和 Redis，并通过服务环境注入 `DATABASE_URL`、`REDIS_URL` 和 `WECOM_APP_SECRET`。配置 `APP_ENV=staging` 或该环境专用的名称、`STORE_DRIVER=sql`、`SERVER_ADDR=127.0.0.1:8080`、`ENTERPRISE_PROVIDER=wecom`、`WECOM_CORP_ID` 和 `WECOM_AGENT_ID`。
2. 把 `APP_URL` 和 `PUBLIC_ORIGIN` 设为后台域名的完整 HTTPS 源，保留安全会话 Cookie，并在同一企微应用中配置该域名的网页授权回调。首次部署时使用 `key:generate` 生成 `APP_KEY`，后续升级沿用该环境的密钥。
3. 在工作目录运行迁移，再用企微通讯录中确认的内部成员 UserID 初始化首位管理员。部署人员从受控的服务器终端执行此命令，同一身份再次执行时保持已初始化状态。管理员随后通过正常的企微扫码和首绑 TOTP 创建会话。

```sh
./wearbase-server key:generate
./wearbase-server migrate --force
./wearbase-server admin:bootstrap --wecom-user-id '<UserID>' --display-name '<管理员姓名>'
./wearbase-server serve
```

已有 `APP_KEY` 的环境从迁移开始。进程管理器使用同一工作目录及环境配置启动服务。

## 钉钉部署

初始化时将 `ENTERPRISE_PROVIDER` 设为 `dingtalk`，填写企业内部应用的 `DINGTALK_CORP_ID` 和 `DINGTALK_CLIENT_ID`，通过服务环境注入 `DINGTALK_CLIENT_SECRET`。沿用上面的 PostgreSQL、Redis、HTTPS 和 `APP_KEY` 设置。

在钉钉安全设置中登记完整的 `https://<后台域名>/login/callback`。为应用开通读取用户本人通讯录和按 UnionID 查企业 UserID 的权限，并将参加验收的管理员及普通成员纳入可访问范围。CorpId、Client ID 和 Client Secret 必须来自同一组织的内部应用。回调核验使用钉钉签发的企业 ID，并用指定组织签发的应用凭证在通讯录中查询内部成员。 [钉钉网页授权](https://open-dingtalk.github.io/developerpedia/docs/develop/permission/token/browser/get_user_app_token_browser/) · [指定组织签发应用凭证](https://open-dingtalk.github.io/developerpedia/docs/develop/permission/single_to_multi/new_get_app_token/) · [钉钉通讯录查询](https://dingtalk.apifox.cn/api-9093157)

空库迁移后，在服务器终端使用钉钉管理后台通讯录中确认的成员 **UserID** 初始化首位管理员。

```sh
./wearbase-server migrate --force
./wearbase-server admin:bootstrap --dingtalk-user-id '<UserID>' --display-name '<管理员姓名>'
./wearbase-server serve
```

管理员随后用该钉钉账号扫码并完成首次 TOTP。用另一内部成员账号发起申请，验证待审时无法登录。审批后让成员完成绑定，再验证再次登录和退出。外部组织及外部联系人应被拒绝。

本地回归可在 `pg_concurrency.py` 的隔离 PostgreSQL 和 Redis 配置下设置 `WEARBASE_TEST_DINGTALK_FLOW=1`。该场景以本地钉钉协议夹具驱动真实 Volo HTTP、JSON 和 Protobuf 入口。真实扫码需使用测试应用和已登记的 HTTPS 回调地址。

## 飞书部署

在初始化时设置 `ENTERPRISE_PROVIDER=feishu`。填写目标组织的 `FEISHU_TENANT_KEY` 与该组织自建应用的 `FEISHU_APP_ID`，通过服务环境注入 `FEISHU_APP_SECRET`。应用发布后，将首位管理员及验收员工纳入应用可用范围。 [飞书网页登录](https://open.feishu.cn/document/ukTMukTMukTM/uETOwYjLxkDM24SM5AjN?lang=zh-CN)

在飞书安全设置登记 `https://<后台域名>/login/callback`，开通获取用户 `user_id` 的字段权限 `contact:user.employee_id:readonly`。服务器用 S256 PKCE 将授权码绑定到本次登录，并以飞书返回的 `tenant_key` 和 `user_id` 核验企业成员。 [飞书获取用户信息](https://open.larkoffice.com/document/uAjLw4CM/ukTMukTMukTM/reference/authen-v1/user_info/get)

从空库迁移后，在服务器终端使用公司通讯录中的成员 **User ID** 绑定首位管理员。随后用对应飞书账号授权登录并完成首次 TOTP。员工获批并首次绑定后，每次重新登录输入当期验证码即可。 [飞书用户标识](https://open.feishu.cn/document/platform-overveiw/basic-concepts/user-identity-introduction/introduction)

```sh
./wearbase-server migrate --force
./wearbase-server admin:bootstrap --feishu-user-id '<UserID>' --display-name '<管理员姓名>'
./wearbase-server serve
```

在 `pg_concurrency.py` 的隔离 PostgreSQL 和 Redis 配置下设置 `WEARBASE_TEST_FEISHU_FLOW=1`，可回放飞书授权、审批及再次 TOTP 登录。真实回调使用飞书测试应用和已登记的 HTTPS 地址。

## 配置 Web 和 API 的同源路由

将 Web 包解到 `/srv/wearbase/web/`，其中 `dist/index.html` 是后台入口。在后台域名现有的 Nginx HTTPS `server` 块里包含包内的配置片段。

```nginx
include /srv/wearbase/web/deploy/nginx-wearbase.conf;
```

配置片段把 `/api/` 与 `/pb/` 转发到本机 Rust 服务，其余页面由 Web 提供。`/login/callback` 直接返回后台入口，并关闭该路径的 Nginx 访问日志，避免把企业授权回调参数写入访问日志。变更安装路径或本地监听端口时，同步修改片段中的 `root` 或 `proxy_pass`。验证 `nginx -t` 通过后，由环境管理员重新加载配置。

## 可选的本地 Agent

按[接入说明](agent-stream.md)设置专用机器凭据摘要与 TCP 对端白名单。在 Nginx 的 `/api/v1/agent/stream` 精确匹配块中配置 Agent 出口网段。默认只放行回环地址。使用多实例时将通道路由到单一实例。启用前先用 `make test-agent-stream` 在本地回放。

## 测试环境验收

1. 通过 HTTPS 直接打开 `/login` 和 `/login/callback`，确认浏览器加载 Web 页面。访问 `/api/version`，核对返回的服务端版本与发布包一致。
2. 用配置的企微测试应用扫码，确认回到同一 HTTPS 域名。首位管理员完成 TOTP 绑定后进入后台，下次扫码进入日常验证码校验。
3. 用另一企微成员发起申请，管理员按编号批准并授予只读角色。确认普通用户可完成首次绑定、访问已授权页面并正常退出。

## v0.3 存储与通知测试环境

启用[通知试发幂等](architecture.md#通知试发契约)前，先执行[数据库迁移](../database/migrations/2026_01_24_000000_bind_notification_retries.rs)，再升级全部服务实例，最后发布 Web。各实例需共用 PostgreSQL 和同一持久化 `APP_KEY`。升级期间暂停试发，旧实例和迁移前的历史记录未登记幂等键。轮换密钥前核对待确认记录，密钥变化会改变内容摘要。

在隔离测试部署中设置 `APP_ENV=staging`、`STORE_DRIVER=sql`，并先运行数据库迁移。使用部署环境管理连接时，在 `WEARBASE_INTEGRATION_PROFILES` 的 JSON 数组登记测试资源的非密钥配置。每项的 `credentialRef` 以小写字母或数字开头，其余字符可用小写字母、数字和下划线，最长 48 字符。后台选择配置时使用这个引用。

| `provider` | 该项需要的字段 |
| --- | --- |
| `OSS` | `credentialRef`、`region`、`bucket`、`objectPrefix` |
| `COS` | `credentialRef`、`region`、`bucket`（含 APPID 后缀）、`objectPrefix` |
| `ALIYUN_SMS` | `credentialRef`、`region`、`signName`（实际签名文本）、`allowedTestNumbers` |
| `TENCENT_SMS` | `credentialRef`、`region`、`signName`、`sdkAppId`、`allowedTestNumbers` |
| `SMTP` | `credentialRef`、`smtpHost`、`smtpPort`、`sender`、`allowedTestEmails` 和可选 `senderName` |

例如 OSS 项使用 `credentialRef` 值 `oss_test`，部署时通过服务的受限运行环境注入 `WEARBASE_INTEGRATION_OSS_TEST_ACCESS_KEY_ID`、`WEARBASE_INTEGRATION_OSS_TEST_SECRET_ACCESS_KEY`，临时凭据还需 `WEARBASE_INTEGRATION_OSS_TEST_SESSION_TOKEN`。COS 和短信通道将变量名中的 `OSS_TEST` 替换成对应引用的大写形式。部署管理的 SMTP 使用下文列出的账号和密码变量。为测试部署单独准备凭据与资源。集成配置可用于 `staging`、`testing`、`local` 或 `development` 环境。自动化夹具通过 `APP_ENV=testing` 和 `WEARBASE_INTEGRATION_FIXTURES=true` 启用，夹具与真云配置互斥。

### OSS 与 COS

在 WearBase 测试后台打开「对象存储」，选择 OSS 或 COS。在「配置方式」选择「控制台配置」，填写地域、完整 Bucket 名、非空测试前缀及该前缀专用的 AccessKey。COS 的地域形如 `ap-guangzhou`，Bucket 名需要带 APPID 后缀。临时凭据可填写对应的 SessionToken。首次保存需要完整的密钥对，之后保留密钥或填写新的一对。保存通过既有逐笔 TOTP，配置立即生效。配置详情仅显示地域、Bucket 和前缀。

服务端使用部署中已有的 `APP_KEY` 加密后台录入的连接数据。在预发布服务器启用此功能前先应用新版本数据库迁移，并确保各实例使用同一持久化应用密钥。已经由部署环境管理的凭据可继续在后台选择。


1. 分别登记测试负责人、区域及私有 Bucket 内的非空 `objectPrefix`。给 WearBase 凭据授予该前缀的对象读取和写入权限，并在测试资源上设置前缀范围的生命周期清理。测试对象上限为 64 KiB。对象键相对于该前缀填写，使用英文、数字、点、下划线、连字符及分隔路径段的斜线。 [OSS 前缀权限](https://www.alibabacloud.com/help/zh/oss/user-guide/access-control-base-on-ram-policy) · [COS 最小权限](https://cloud.tencent.com/document/product/436/38618)
2. 用有权限的后台账号分别保存两家的连接，保存时完成逐笔 TOTP。为每次验收使用新的测试对象键，防止覆盖先前的验收对象。每家分别写入与读回同一份测试内容，对照内容并记录两项操作的记录 ID。

### 阿里云与腾讯云国内短信

1. 在两家短信控制台登记与业务主体匹配的实名资质、已生效的签名和审核通过的模板。阿里云测试手机号按控制台流程绑定。腾讯云创建独立短信应用并记录 SDK AppID。 [阿里云测试短信](https://help.aliyun.com/zh/sms/user-guide/send-test-messages-1/) · [腾讯云国内短信](https://cloud.tencent.com/document/product/382/37745)
2. 在预发布运行环境登记各自的测试凭据和 `allowedTestNumbers` 列表，使用已授权的中国大陆内部测试号码。阿里云凭据需要 `dysms:SendSms` 与 `dysms:QuerySendDetails`。腾讯云凭据需要 `sms:SendSms` 与 `sms:PullSmsSendStatusByPhoneNumber`。腾讯云这两个操作在 CAM 中为操作级，可进一步限制调用来源 IP。 [阿里云下发查询](https://help.aliyun.com/zh/sms/developer-reference/api-dysmsapi-2017-05-25-querysenddetails) · [腾讯云操作授权](https://cloud.tencent.com/document/product/598/85395)
3. 在 WearBase 通知渠道分别选择阿里云或腾讯云。保存模板时填写云模板编号，正文为审核版预览副本。阿里云变量名对应云模板的变量。腾讯云按定义顺序填入模板位置。试发一次只提交一个白名单号码，实际手机会收到短信。用返回的记录 ID 查询运营商回执。发送响应不明确时保留待确认状态，避免自动补发。 [阿里云发送接口](https://help.aliyun.com/zh/sms/developer-reference/api-dysmsapi-2017-05-25-sendsms) · [腾讯云发送接口](https://cloud.tencent.com/document/product/382/55981)

### SMTP 邮件

先应用数据库迁移，并确保预发布各实例共用同一持久化 `APP_KEY`。从旧版升级时，从运行环境移除 `AMAZON_SES` 配置。邮件历史记录可按原记录 ID 查询。

1. 在 WearBase 打开「通知渠道 → SMTP 邮件 → 控制台配置」。填写 SMTP 主机、隐式 TLS 端口（通常为 465）、发件邮箱、可选的发件人名称、SMTP 账号与密码，以及测试收件白名单。SMTP 握手会校验主机证书。 [隐式 TLS 邮件提交](https://www.rfc-editor.org/rfc/rfc8314.html#section-3.3)
2. 通过逐笔 TOTP 保存。服务端用 `APP_KEY` 加密保存连接，配置即时生效。只修改发件资料或白名单时，可将账号和密码同时留空以保留凭据。更换 SMTP 主机或端口时，重新填写完整账号和密码。
3. 保存邮件模板并预览后，向白名单内单个收件邮箱试发。结果 `ACCEPTED` 表示 SMTP 服务器已接收，可在授权测试邮箱核验收件。服务端明确拒绝会显示失败。连接中断等不明确情况会保留待确认，避免自动重发。 [SMTP 接收与投递责任](https://www.rfc-editor.org/rfc/rfc5321.html#section-6.1)

「个人详情 → 邮箱绑定」使用当前 SMTP 连接，并沿用测试收件白名单。配置完成后，可在授权收件邮箱验证绑定和更改流程。无可用 SMTP 配置时，系统返回暂不可用。生产独立发件通道尚无配置入口。

已有部署管理的 SMTP 凭据可通过「部署登记的凭据引用」选择。若引用为 `smtp_test`，运行环境使用 `WEARBASE_INTEGRATION_SMTP_TEST_SMTP_USERNAME` 和 `WEARBASE_INTEGRATION_SMTP_TEST_SMTP_PASSWORD` 提供账号和密码。

模板变量写作 `{{name}}`。变量名以英文字母或下划线开头，后续可用英文字母、数字和下划线，最长 48 字符。HTML 正文只允许在普通文本节点插入变量，例如 `<p>{{name}}</p>`。标签、属性、注释和脚本、样式、标题等特殊文本区使用静态内容。

PostgreSQL 测试部署应运行 Laravel 的 `schedule:work` 或每分钟执行 `schedule:run`。存储结果和通知结果默认各保留 90 天，可分别设置 `STORAGE_RESULT_RETENTION_DAYS` 和 `NOTIFICATION_RESULT_RETENTION_DAYS`，取值为 1 至 365。调度任务每天清理过期结果，也可单独执行 `./wearbase-server integration-results:prune`。对象数据的清理由测试 Bucket 的前缀生命周期规则处理。

需要诊断与审批时，先迁移事件表并核对 SQL、Redis、应用版本和机器身份。按[通道配置](agent-stream.md)区分指标读取、写入和依赖采集，依赖采集只启用一个实例。另按[独立监控](../apps/monitor/README.md)部署服务器探测服务。按[通知插件说明](../apps/dsh-agent/README.md#本机企微通知)在本机 DSH 单独启动通知订阅和 HTTPS 探活。服务器不持有群 Webhook。切换旧环境先排空监控投递队列，核对历史去重记录和待通知修订，再停用旧投递进程。后台审批和插件离线验证通过后，推送、建 MR、上线及开通真实通知仍需单独授权。

升级逐版通知时，先暂停旧服务端的通知消费，按顺序执行 `2026_01_26_000000_queue_incident_notifications` 和 `2026_01_27_000000_retry_incident_notifications` 迁移，再让通知插件连接新版服务。迁移期间短暂阻塞事件写入，旧表中每个仍待通知的事件只补入现存的一版。已经被覆盖的旧状态无法还原，已经确认的事件不会重发。保留本机通知目录中的去重记录。不要让旧版通知服务与新版同时消费，回退时也要暂停旧版消费并保留队列。以队列表行数检查待发消息总量，长时间积压时检查机器人连接、群投递回执和本机可用空间。

重试迁移只增加列，已有队列按迁移时间起算等待时长，初始失败计数为零，立即可投递。先升级服务端，再升级本机通知插件。用 [DSH 状态](../apps/dsh-agent/README.md#本机企微通知)核对队列采样时间和待发数量。回退插件前先停发并确认本地没有未完成的投递标记，旧插件只识别数字修订号。存在未确认尝试时保留新版插件和状态目录进行补投。服务端回退时保留新增列和待发记录，旧版不识别退避时间。

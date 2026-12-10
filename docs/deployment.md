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

## 测试环境验收

1. 通过 HTTPS 直接打开 `/login` 和 `/login/callback`，确认浏览器加载 Web 页面。访问 `/api/version`，核对返回的服务端版本与发布包一致。
2. 用配置的企微测试应用扫码，确认回到同一 HTTPS 域名。首位管理员完成 TOTP 绑定后进入后台，下次扫码进入日常验证码校验。
3. 用另一企微成员发起申请，管理员按编号批准并授予只读角色。确认普通用户可完成首次绑定、访问已授权页面并正常退出。

## v0.3 存储与通知测试环境

在隔离测试部署中设置 `APP_ENV=staging`、`STORE_DRIVER=sql`，并先运行数据库迁移。`WEARBASE_INTEGRATION_PROFILES` 接受 JSON 数组，其中只放测试资源的非密钥配置。每项的 `credentialRef` 以小写字母或数字开头，其余字符可用小写字母、数字和下划线，最长 48 字符。后台选择配置时使用这个引用。

| `provider` | 该项需要的字段 |
| --- | --- |
| `OSS` | `credentialRef`、`region`、`bucket`、`objectPrefix` |
| `COS` | `credentialRef`、`region`、`bucket`（含 APPID 后缀）、`objectPrefix` |
| `AWS_SMS` | `credentialRef`、`region`、`sender`（模拟发送号码的资源 ID 或 ARN）、`configurationSet`、`queueUrl` |
| `AMAZON_SES` | `credentialRef`、`region`、`sender`（已验证的测试发件地址）、`configurationSet`、`queueUrl` |

例如 OSS 项使用 `credentialRef` 值 `oss_test`，部署时通过服务的受限运行环境注入 `WEARBASE_INTEGRATION_OSS_TEST_ACCESS_KEY_ID`、`WEARBASE_INTEGRATION_OSS_TEST_SECRET_ACCESS_KEY`，临时凭据还需 `WEARBASE_INTEGRATION_OSS_TEST_SESSION_TOKEN`。其他通道将变量名中的 `OSS_TEST` 替换成对应引用的大写形式。为测试部署单独准备凭据与资源，凭据只通过运行环境注入。集成配置可用于 `staging`、`testing`、`local` 或 `development` 环境。自动化夹具通过 `APP_ENV=testing` 和 `WEARBASE_INTEGRATION_FIXTURES=true` 启用，夹具与真云配置互斥。

### OSS 与 COS

1. 分别登记测试负责人、区域及私有 Bucket 内的非空 `objectPrefix`。给 WearBase 凭据授予该前缀的对象读取和写入权限，并在测试资源上设置前缀范围的生命周期清理。测试对象上限为 64 KiB。对象键相对于该前缀填写，使用英文、数字、点、下划线、连字符及分隔路径段的斜线。 [OSS 前缀权限](https://www.alibabacloud.com/help/zh/oss/user-guide/access-control-base-on-ram-policy) · [COS 最小权限](https://cloud.tencent.com/document/product/436/38618)
2. 用有权限的后台账号选择各自的凭据引用，保存时完成逐笔 TOTP。为每次验收使用新的测试对象键，防止覆盖先前的验收对象。每家分别写入与读回同一份测试内容，对照内容并记录两项操作的记录 ID。

### AWS 短信与 Amazon SES

1. 为 AWS 短信申请美国模拟发送号码，配置 `sender` 为该号码的 `phone-…` 资源 ID 或完整 ARN。WearBase 通过 `DescribePhoneNumbers` 确认号码为 `SIMULATOR` 且已激活，再调用 `SendTextMessage`。短信模拟成功使用 `+14254147755`，失败使用 `+14254147167`。将短信配置集的 `TEXT_ALL` 事件发送到该渠道的 SNS 主题。 [AWS 短信模拟号码](https://docs.aws.amazon.com/sms-voice/latest/userguide/test-phone-numbers.html) · [短信 SNS 事件目的地](https://docs.aws.amazon.com/sms-voice/latest/userguide/configuration-sets-sns-add.html)
2. 为 Amazon SES 使用同一测试区域内已验证的独立发件地址，禁用该身份的邮件反馈转发。启用 SES 配置集的 SNS 事件目的地，选择 `Delivery`、`Bounce` 和 `Complaint`，使退信和投诉通过该目的地发送。WearBase 调用 `GetEmailIdentity` 和 `GetConfigurationSetEventDestinations` 确认后再调用 `SendEmail`。测试身份需要 `ses:ApplyTrackingConfigurationOverrides`，并限制请求中打开和点击跟踪都只能设为 `DISABLED`。正常与退信分别使用 `success@simulator.amazonses.com` 和 `bounce@simulator.amazonses.com`。 [邮件反馈和 SNS 配置](https://docs.aws.amazon.com/ses/latest/dg/configure-sns-notifications.html) · [SES 跟踪覆盖权限](https://docs.aws.amazon.com/ses/latest/dg/configuration-overrides.html) · [SES 邮箱模拟器](https://docs.aws.amazon.com/ses/latest/dg/send-an-email-from-console.html)
3. 每个通知配置使用独立的标准 SQS 队列，为对应主题创建队列订阅。队列策略只允许对应的 SNS 主题投递，使用其完整 `aws:SourceArn` 限制来源。`queueUrl` 使用同区域的 `https://sqs.<region>.amazonaws.com/<account>/<queue>` 形式。为 WearBase 测试凭据授予该队列的 `ReceiveMessage` 和 `DeleteMessage` 权限。 [SNS 到 SQS 的订阅权限](https://docs.aws.amazon.com/sns/latest/dg/subscribe-sqs-queue-to-sns-topic.html)
4. 在后台用两种模拟目标分别发起短信和邮件测试，复制各自的记录 ID，通过查询刷新状态。受理后等到模拟成功或失败事件抵达队列，核对对应终态及脱敏失败原因。验收证据只保留测试记录 ID、终态和脱敏信息。

模板变量写作 `{{name}}`。变量名以英文字母或下划线开头，后续可用英文字母、数字和下划线，最长 48 字符。HTML 正文只允许在普通文本节点插入变量，例如 `<p>{{name}}</p>`。标签、属性、注释和脚本、样式、标题等特殊文本区使用静态内容。

短信请求的 Context 和 SES 消息标签均带上本地测试记录 ID。若沙箱已受理但发送响应丢失，后续回执仍可更新原记录，无需重复提交测试。 [AWS 短信 Context](https://docs.aws.amazon.com/pinpoint/latest/apireference_smsvoicev2/API_SendTextMessage.html) · [SES 回执标签](https://docs.aws.amazon.com/ses/latest/dg/event-publishing-retrieving-sns-contents.html)

PostgreSQL 测试部署应运行 Laravel 的 `schedule:work` 或每分钟执行 `schedule:run`。调度任务每分钟读取通知沙箱回执、持久化终态，再确认队列消息。也可用 `./wearbase-server integration-notifications:reconcile` 单独检查回执。存储结果和通知结果默认各保留 90 天，可分别设置 `STORAGE_RESULT_RETENTION_DAYS` 和 `NOTIFICATION_RESULT_RETENTION_DAYS`，取值为 1 至 365。调度任务每天清理过期结果，也可单独执行 `./wearbase-server integration-results:prune`。对象数据的清理由测试 Bucket 的前缀生命周期规则处理。

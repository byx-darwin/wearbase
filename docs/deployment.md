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

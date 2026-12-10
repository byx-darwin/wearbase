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

## 配置 Web 和 API 的同源路由

将 Web 包解到 `/srv/wearbase/web/`，其中 `dist/index.html` 是后台入口。在后台域名现有的 Nginx HTTPS `server` 块里包含包内的配置片段。

```nginx
include /srv/wearbase/web/deploy/nginx-wearbase.conf;
```

配置片段把 `/api/` 与 `/pb/` 转发到本机 Rust 服务，其余页面由 Web 提供。`/login/callback` 直接返回后台入口，并关闭该路径的 Nginx 访问日志，避免把企微回调参数写入访问日志。变更安装路径或本地监听端口时，同步修改片段中的 `root` 或 `proxy_pass`。验证 `nginx -t` 通过后，由环境管理员重新加载配置。

## 测试环境验收

1. 通过 HTTPS 直接打开 `/login` 和 `/login/callback`，确认浏览器加载 Web 页面。访问 `/api/version`，核对返回的服务端版本与发布包一致。
2. 用配置的企微测试应用扫码，确认回到同一 HTTPS 域名。首位管理员完成 TOTP 绑定后进入后台，下次扫码进入日常验证码校验。
3. 用另一企微成员发起申请，管理员按编号批准并授予只读角色。确认普通用户可完成首次绑定、访问已授权页面并正常退出。

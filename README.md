# WearBase

WearBase 是面向多 App 智能穿戴业务的运营后台。本仓库从 Rust 服务端工程起步。产品规划覆盖后台人员授权、按 App 配置限流与服务渠道，以及设备绑定和同步查询。

## 工程结构

- `apps/server` 提供基于 Laravel Rust 和 Volo-HTTP 的服务入口。
- `apps/web` 提供后台 Web 应用。
- `crates/core` 存放共享逻辑。
- `database/migrations` 存放数据库迁移。

服务端装配、路由、业务层和验证入口见[架构说明](docs/architecture.md)。
完整后台的同源 HTTPS 部署与空库初始化见[部署说明](docs/deployment.md)。

## 本地开发

使用仓库指定的 Rust 工具链检查工作区。

```sh
cargo check --locked --workspace --all-targets
cargo test --locked --workspace
```

启动服务前准备 PostgreSQL 和 Redis，复制 `.env.example` 为 `.env`，填写本机的 `DATABASE_URL` 和 `REDIS_URL`。在项目根目录执行以下命令初始化应用密钥、迁移数据库并启动服务。

```sh
cargo run --locked -p wearbase-server -- key:generate
cargo run --locked -p wearbase-server -- migrate
cargo run --locked -p wearbase-server -- serve
```

默认本地健康检查地址为 `http://127.0.0.1:8080/health`。

## 模板来源

基于 [byx-darwin/rust-lib-template 的固定版本](https://github.com/byx-darwin/rust-lib-template/tree/65c2bbf92ab870fc99c600a237120c19f9ec908e) 生成，选用 `project_kind=server`、`laravel_database=postgres`、`laravel_session=redis` 和 `laravel_queue=redis`。

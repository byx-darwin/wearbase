# PostgreSQL 与 Redis 验收

调整查询或迁移时按 [Rust 技能表](rust.md)选择相关技能。跨模块改动可查[架构说明](../architecture.md)。数据库回放前确认使用一次性 PostgreSQL 实例和隔离的本机 Redis。只向测试进程注入必要配置，不得指向共享库或清空共享 Redis。

## 候选版本与连接

1. 用受控环境提供 `WEARBASE_TEST_PG_ADMIN_URL`，目标为空维护库，使用能建库和建角色的专用测试账号。运行 `python3 apps/server/tests/pg_concurrency.py --preflight-only`。包括 `postgres` 和 `template1` 在内，维护库已有用户表就拒绝运行。预检只检查当前数据库和账号权限。建库和建角色影响整个集群，须独立确认集群为本次测试专用。
2. 准备 `psql` 或设置 `PSQL` 指向已有客户端。本机隔离 Redis 通过 `REDIS_URL` 提供。验证企微、钉钉、飞书时，按范围将 `WEARBASE_TEST_WECOM_FLOW`、`WEARBASE_TEST_DINGTALK_FLOW`、`WEARBASE_TEST_FEISHU_FLOW` 设为 `1`。这些开关调用当前源码的 Rust 库测试，逐家报告模拟身份流程。另列候选二进制的进程结果。
3. 按[验证清单](verification.md)构建候选。清除旧的 `WEARBASE_BINARY`，或确保与命令行候选一致。运行 `python3 apps/server/tests/pg_concurrency.py "$binary"`。核对实际路径和 SHA-256，逐项记录跳过的场景。

## 迁移变更

空库初始化和旧库升级都需验证。涉及业务或队列迁移的 PR 由 [CI](../../.github/workflows/build.yml) 从目标分支的基准提交构建旧版。首次合入只有模板的目标分支时，改用来源分支第一父链上的上一版业务表结构。若从未有过业务表，只验证空库初始化并说明原因。

本地在独立构建目录准备迁移前版本的可执行文件，设置 `WEARBASE_PREVIOUS_BINARY` 指向它，再运行上述回放。选择含旧版账号、申请和角色表且确有待执行迁移的基线。

[升级用例](../../apps/server/tests/pg_concurrency.py)在专用临时库用旧版本建表，先写入成员、角色、授权和待审批申请，再运行新候选迁移。核对迁移数量、业务记录、版本和授权范围。新增迁移涉及其他表时扩展相应的升级前数据和升级后断言。未提供旧版时明确记录升级未验。

## 测试资源清理

- 启动前核实实例、端口、专用账号和数据目录的归属，记录本轮进程、容器、库、角色及 Redis 命名空间。不要记录连接串。为正常结束、失败和中断安排清理。
- 回放结束先停止本轮写入和工作进程。只清理能确认由本轮创建的临时资源。禁止清空共享 Redis、按模糊前缀批量删除或移除他人数据库、角色及卷。
- 复查残留进程、容器、监听端口、临时库、角色和键。一次性实例整体销毁时核对实例及专属卷的移除结果。保留脱敏验收材料，列明未清理项、原因和影响。

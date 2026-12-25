# 身份与准入

- 改登录先沿 [service.rs](service.rs) 核对企业身份、一次性状态、浏览器绑定、挑战和正式会话的签发顺序。身份提供方的重试约束见[架构说明](../../../../../docs/architecture.md#修改入口)。一次性授权码只交换一次。
- 验证器动态码只用于登录和首次绑定。更换设备沿[同一企业身份重验](service/replacement.rs)、[票据与挑战校验](replacement.rs)追到[换绑事务](repository/replacement.rs)和[内存实现](../../infrastructure/store/replacement.rs)。覆盖跨会话拒绝、并发提交只成功一次、旧设备失效和审计失败回滚。绑定邮箱用收件邮箱的验证码，按[个人安全](../../../../../docs/architecture.md#个人安全)分别验收。
- 改[准入审批](access.rs)时，在 [SQL](repository.rs) 与[内存](../../infrastructure/store/admission.rs)各查一遍 `preview_review` 和 `review`。开启 `REVIEW_CONFIRMATION` 时，错误确认票据只返回新预览，不能提前开通账号。核对撤权、重复审批、目标部门失效和提交失败时账号、角色、申请状态与审计一致。用[进程回放](../../../tests/admin_api.py)和[隔离数据库回放](../../../tests/pg_concurrency.py)核对最终状态。

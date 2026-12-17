# JSON 与 Protobuf 契约

新增或调整接口前，按[客户端鉴权规划](authentication.md)记录允许的调用方、登录前证明或正式凭据、权限范围和重复提交行为。

1. 从[共享消息与 RPC](../../proto/wearbase/admin/v1)核实字段号、可选性、枚举和错误。保留已发布字段号及缺省语义。新增接口同时核对 [Rust 构建输入](../../apps/server/build.rs)、[Web 生成器](../../proto/gen-web-types.mjs)和[漂移测试的输入清单](../../apps/web/src/api/genDrift.test.ts)。
2. 从 [JSON 路由](../../apps/server/src/routes/api.rs)和 [PB 路由](../../apps/server/src/routes/pb.rs)追到同一服务。按[架构与修改入口](../architecture.md)核对接口注册、业务权限、接口授权、操作确认、审计和两层限流。避免在两个传输层分别实现业务判断。
3. 更新 [Web API 客户端](../../apps/web/src/api)，保留 ProtoJSON 字段映射和敏感请求的显式重试语义。使用[验证清单](verification.md)重新生成类型，禁止手改生成物。核对成功、拒绝、框架错误和跨协议计数。

# Astryx 管理平台开发

从 [React 入口](../../apps/web/src/main.tsx)、[路由](../../apps/web/src/App.tsx)和[业务页面](../../apps/web/src/pages)开始。按[管理平台对接说明](../frontend-astryx-integration.md)核实已接入的能力。界面和交互参照 [Astryx 原版](../../apps/web/astryx/src)，功能范围以 WearBase 已确认的需求为准。交付改动落在 `apps/web/src`，使用现有会话、权限、CSRF 和限流处理。

## 菜单和权限

1. 新增或改名主菜单路径时，同步[共享路径清单](../../proto/admin-navigation-paths.txt)、[主导航](../../apps/web/src/adminNavigation.ts)和[页面路由](../../apps/web/src/App.tsx)。旧深链接用路由别名保留页面、标签与访问限制。仅兼容旧地址时保持单一导航入口。
2. [Rust 菜单服务](../../apps/server/src/modules/iam/menu_rules.rs)用共享清单校验写入。[Web 生成器](../../proto/gen-web-types.mjs)用同一文件生成 `ADMIN_MENU_PATHS`。修改清单后按[跨端验证](verification.md)生成并检查差异。
3. 验证 [App 测试](../../apps/web/src/App.test.tsx)、菜单保存和重新登录后的导航。分别使用有权限和无权限的角色检查菜单、直达链接、按钮以及服务端拒绝。导航隐藏只影响展示，服务端仍须鉴权。

## 开发和回归

管理平台和离线页面在独立来源运行。保留严格端口，端口冲突时先检查占用方。不要将离线 Worker 注册到管理平台来源。按照[验证清单](verification.md)分别记录 Vitest、原版 Playwright、管理平台联调和外部服务结果。

视觉变更以现有 Astryx 组件、浅绿主题和响应式交互为基准。按[浏览器验收](verification.md#浏览器与交付)分别核对各宽度的导航、查看和实际写入。权限相关写入同时检查拒绝路径和保存后的真实状态。

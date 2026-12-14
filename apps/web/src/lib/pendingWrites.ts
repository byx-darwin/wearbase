// 敏感写入（分配角色 / 修改角色权限）的冻结意图与待核对状态。
//
// 写入响应丢失（网络/5xx）或核对读取失败后，需要跨弹窗开关、跨路由重挂保留
// 「待核对」状态，只允许只读核对，防止用户在结果未明时重新提交或绕过核对。
// 明确成功但列表刷新失败时，用 phase="saved" 单独表示「已保存，列表未刷新」。
//
// 内存态、按会话与目标隔离，不进入持久存储；退出/换账号时由 SessionProvider
// 调用 clearAllPendingWrites() 清空，避免跨身份泄露。

import type { RoleGrantScope, RoleRpcScope } from "../api/types";

export type PendingWritePhase = "unknown" | "saved";

export type PendingWrite =
  | { kind: "assign"; target: string; roleId: string; phase: PendingWritePhase }
  | { kind: "permissions"; target: string; permissions: string[]; grantScope?: RoleGrantScope; rpcScope?: RoleRpcScope; phase: PendingWritePhase };

const store = new Map<string, PendingWrite>();

function keyOf(sessionId: string, kind: PendingWrite["kind"], target: string): string {
  return `${sessionId}:${kind}:${target}`;
}

export function getPendingWrite(
  sessionId: string,
  kind: PendingWrite["kind"],
  target: string,
): PendingWrite | undefined {
  return store.get(keyOf(sessionId, kind, target));
}

export function setPendingWrite(sessionId: string, value: PendingWrite): void {
  store.set(keyOf(sessionId, value.kind, value.target), value);
}

export function clearPendingWrite(
  sessionId: string,
  kind: PendingWrite["kind"],
  target: string,
): void {
  store.delete(keyOf(sessionId, kind, target));
}

export function clearAllPendingWrites(): void {
  store.clear();
}

import type { ConfirmationRequiredData } from "../api/errors";

// 敏感操作二次确认的交互辅助：确认令牌是短期单次有效的，过期即销毁并
// 要求按最新权威状态重新预览，不自动补交。

export function confirmationExpiresAt(data: ConfirmationRequiredData): number {
  const value = Date.parse(data.expiresAt);
  return Number.isFinite(value) ? value : Number.POSITIVE_INFINITY;
}

export function isConfirmationExpired(
  data: ConfirmationRequiredData,
  now: number = Date.now(),
): boolean {
  return confirmationExpiresAt(data) <= now;
}

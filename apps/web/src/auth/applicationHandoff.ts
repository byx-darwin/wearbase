// 企业回跳后的「本人核对结果」一次性内存交接。
//
// 受理记录、申请编号、姓名与请求 ID 都不进入 URL、浏览器历史或任何持久存储：
// 回调页完成本人查询后，把结果放进与本轮 proof 绑定的一次性内存槽；进度页挂载时
// 只有在当前 proof 与交接记录一致时才消费一次。消费后立即清除，重挂/后退/切换
// 主体都无法恢复上一主体的结果；没有匹配交接时按当前 proof 重新核对。
//
// 这里只保存本次回跳已经核验过的数据，不保存 proof、code、state、挑战或会话凭据。

import type { Application } from "../api/types";

interface ApplicationHandoff {
  proof: string;
  application?: Application;
  /** 本人核对失败（网络/5xx/429/协议错误），保持只读待核对。 */
  verifyFailed?: boolean;
  requestId?: string;
}

let handoff: ApplicationHandoff | null = null;

export function handOffVerifiedApplication(proof: string, application: Application): void {
  handoff = { proof, application };
}

export function handOffVerifyFailure(proof: string, requestId?: string): void {
  handoff = { proof, verifyFailed: true, requestId };
}

/**
 * 消费与当前 proof 匹配的一次性交接。proof 为空、无交接或 proof 不一致时返回 null，
 * 并丢弃不匹配的旧交接，避免串用给其他主体。
 */
export function consumeApplicationHandoff(proof: string | null): ApplicationHandoff | null {
  const current = handoff;
  handoff = null;
  if (!current || !proof || current.proof !== proof) {
    return null;
  }
  return current;
}

/** 清除未消费的交接（退出、清 proof、新 proof 建立时调用）。 */
export function clearApplicationHandoff(): void {
  handoff = null;
}

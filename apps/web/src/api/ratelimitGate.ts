// 模块级单 App 限流门控：在真实 fetch 发包前拦截「自动」请求，避免 429 窗口内
// 列表重挂、模块切换、并行分页等继续消耗单 App 配额。与 React 的 RateLimitProvider
// （驱动倒计时/按钮禁用）同源：两者都消费 `wearbase:ratelimited` 事件，本模块额外
// 在请求边界裁决，不依赖 React 生命周期。
//
// 策略（依据 ux.md 5 / contract.md 错误表）：
// - 有等待值（retryAfterSeconds）：进入共享截止窗口，窗口内拦截自动请求；手动请求
//   仍放行，供窗口届满后人工恢复。
// - 无等待值：进入「限流中」状态，拦截自动请求，允许稍后手动单次重试；手动请求
//   成功后即解除门控（不猜测恢复时间，也不无限冻结关键入口）。
//
// 手动标记是「逐请求」的：调用方在 `request()` 上显式传 `manual: true`，绝不共享
// 跨 await 的异步手动作用域，避免把并行的自动请求（模块切换、分页续读）误判成手动。

interface GateState {
  retryUntil: number;
  retryAfterSeconds?: number;
}

let gate: GateState | null = null;
// 限流状态代际：每次收到新的 429（`recordRateLimited`）都自增，用于让「旧的手动
// 请求的成功响应」无法清除「在其挂起期间刚建立的新限流状态」。
let gateVersion = 0;

/** 收到 429 时记录共享限流窗口。已有明确截止时间时不得缩短。 */
export function recordRateLimited(retryAfterSeconds?: number): void {
  gateVersion += 1;
  const now = Date.now();
  if (typeof retryAfterSeconds === "number" && retryAfterSeconds > 0) {
    const nextUntil = now + retryAfterSeconds * 1000;
    if (gate && gate.retryAfterSeconds !== undefined && gate.retryUntil > nextUntil) {
      return;
    }
    gate = { retryAfterSeconds, retryUntil: nextUntil };
    return;
  }
  // 无等待值的 429：仅当已有明确窗口「仍在生效」时保留；已过期（retryUntil <= now）
  // 的旧窗口不得吞掉新的无等待 429，否则窗口到期后再次 429 会被误判为已恢复。
  if (gate && gate.retryAfterSeconds !== undefined && now < gate.retryUntil) {
    return;
  }
  gate = { retryUntil: Number.POSITIVE_INFINITY };
}

/** 当前是否处于限流窗口内（自动请求应被拦截）。 */
export function isRateLimitedNow(now: number = Date.now()): boolean {
  return gate !== null && now < gate.retryUntil;
}

/**
 * 读取当前「有明确等待时间」的活跃窗口状态，供界面（RateLimitProvider 挂载/事件）与
 * 发包层读取同一截止时间；无等待值或窗口已过期返回 null（无等待 429 不冻结入口）。
 */
export function currentRateLimitState(now: number = Date.now()): {
  retryAfterSeconds: number;
  retryUntil: number;
} | null {
  if (!gate || gate.retryAfterSeconds === undefined) {
    return null;
  }
  if (now >= gate.retryUntil) {
    return null;
  }
  return { retryAfterSeconds: gate.retryAfterSeconds, retryUntil: gate.retryUntil };
}

/** 剩余等待秒数（用于被拦截的自动请求携带一致的结构化 data）。 */
export function currentRetryAfterSeconds(now: number = Date.now()): number | undefined {
  if (!gate || gate.retryAfterSeconds === undefined) {
    return undefined;
  }
  return Math.max(0, Math.ceil((gate.retryUntil - now) / 1000));
}

/** 读取当前限流状态代际：手动请求发请求前快照，成功时据此决定是否清除。 */
export function currentRateLimitVersion(): number {
  return gateVersion;
}

/** 手动请求成功且期间没有更新的 429 时解除门控（旧成功不得清除更新的限制）。 */
export function clearRateLimitedIf(version: number): void {
  if (version === gateVersion) {
    gate = null;
  }
}

/** 仅测试使用：重置门控状态。 */
export function resetRateLimitGate(): void {
  gate = null;
  gateVersion = 0;
}

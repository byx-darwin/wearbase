// 未标注作用域的旧响应保留全局门控，接口限流状态按请求路径分别记录。

interface GateState {
  retryUntil: number;
  retryAfterSeconds?: number;
}

const gates = new Map<string | undefined, GateState>();
const versions = new Map<string | undefined, number>();
// 限流状态代际：每次收到新的 429（`recordRateLimited`）都自增，用于让「旧的手动
// 请求的成功响应」无法清除「在其挂起期间刚建立的新限流状态」。
let gateVersion = 0;

/** 收到 429 时记录共享限流窗口。已有明确截止时间时不得缩短。 */
export function recordRateLimited(retryAfterSeconds?: number, path?: string): void {
  versions.set(path, ++gateVersion);
  const gate = gates.get(path);
  const now = Date.now();
  if (typeof retryAfterSeconds === "number" && retryAfterSeconds > 0) {
    const nextUntil = now + retryAfterSeconds * 1000;
    if (gate && gate.retryAfterSeconds !== undefined && gate.retryUntil > nextUntil) {
      return;
    }
    gates.set(path, { retryAfterSeconds, retryUntil: nextUntil });
    return;
  }
  // 无等待值的 429：仅当已有明确窗口「仍在生效」时保留；已过期（retryUntil <= now）
  // 的旧窗口不得吞掉新的无等待 429，否则窗口到期后再次 429 会被误判为已恢复。
  if (gate && gate.retryAfterSeconds !== undefined && now < gate.retryUntil) {
    return;
  }
  gates.set(path, { retryUntil: Number.POSITIVE_INFINITY });
}

/** 当前是否处于限流窗口内（自动请求应被拦截）。 */
export function isRateLimitedNow(now: number = Date.now(), path?: string): boolean {
  return now < (gates.get(path)?.retryUntil ?? now);
}

/**
 * 读取当前「有明确等待时间」的活跃窗口状态，供界面（RateLimitProvider 挂载/事件）与
 * 发包层读取同一截止时间；无等待值或窗口已过期返回 null（无等待 429 不冻结入口）。
 */
export function currentRateLimitState(now: number = Date.now(), path?: string): {
  retryAfterSeconds: number;
  retryUntil: number;
} | null {
  const gate = gates.get(path);
  if (!gate || gate.retryAfterSeconds === undefined) {
    return null;
  }
  if (now >= gate.retryUntil) {
    return null;
  }
  return { retryAfterSeconds: gate.retryAfterSeconds, retryUntil: gate.retryUntil };
}

/** 剩余等待秒数（用于被拦截的自动请求携带一致的结构化 data）。 */
export function currentRetryAfterSeconds(now: number = Date.now(), path?: string): number | undefined {
  const gate = gates.get(path);
  if (!gate || gate.retryAfterSeconds === undefined) {
    return undefined;
  }
  return Math.max(0, Math.ceil((gate.retryUntil - now) / 1000));
}

/** 读取当前限流状态代际：手动请求发请求前快照，成功时据此决定是否清除。 */
export function currentRateLimitVersion(path?: string): number {
  return versions.get(path) ?? 0;
}

/** 手动请求成功且期间没有更新的 429 时解除门控（旧成功不得清除更新的限制）。 */
export function clearRateLimitedIf(version: number, path?: string): void {
  if (version === currentRateLimitVersion(path)) {
    gates.delete(path);
    versions.delete(path);
  }
}

/** 仅测试使用：重置门控状态。 */
export function resetRateLimitGate(): void {
  gates.clear();
  versions.clear();
  gateVersion = 0;
}

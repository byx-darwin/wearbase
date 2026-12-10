import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import { currentRateLimitState } from "../api/ratelimitGate";

// 全局共享的单 App 限流状态：任何请求收到 429 后经 `wearbase:ratelimited`
// 事件汇聚于此。策略（依据 ux.md 5 / contract.md 错误表）：
// - 有等待值（retryAfterSeconds）：进入共享截止时间窗口，窗口内禁用提交并
//   倒计时；届满仅恢复手动操作，不自动重放。
// - 无等待值：不猜测恢复时间，也不无限冻结关键入口——按钮保持可用以便
//   稍后手动单次重试，由页面的错误提示引导；不自动重放（查询 retry:false）。
// 统一以 `blocked` 作为「当前不可提交」的唯一开关，弹窗确认与启动恢复同样消费。

interface RateLimitState {
  retryAfterSeconds?: number;
  retryUntil: number;
}

interface RateLimitContextValue {
  blocked: boolean;
  retryAfterSeconds?: number;
  remaining: number;
}

const RateLimitContext = createContext<RateLimitContextValue | null>(null);

export function RateLimitProvider({ children }: { children: ReactNode }) {
  // 挂载时从请求门控读取当前截止时间（界面与发包层同一来源），重挂/回跳不丢失窗口。
  const [limit, setLimit] = useState<RateLimitState | null>(() => currentRateLimitState());
  const [remaining, setRemaining] = useState(0);

  useEffect(() => {
    // 生产路径先记录请求门控再广播事件；这里直接从门控读取，不重算截止时间。
    function onRateLimited() {
      setLimit(currentRateLimitState());
    }
    window.addEventListener("wearbase:ratelimited", onRateLimited);
    return () => window.removeEventListener("wearbase:ratelimited", onRateLimited);
  }, []);

  useEffect(() => {
    if (!limit || limit.retryAfterSeconds === undefined) {
      setRemaining(0);
      return;
    }
    const tick = () => {
      const value = Math.max(0, Math.ceil((limit.retryUntil - Date.now()) / 1000));
      setRemaining(value);
      if (value <= 0) {
        setLimit(null);
      }
    };
    tick();
    const timer = window.setInterval(tick, 1000);
    return () => window.clearInterval(timer);
  }, [limit]);

  // 仅在有明确等待时间且仍在窗口内时阻断提交；无等待值不冻结入口。
  const blocked =
    limit !== null && limit.retryAfterSeconds !== undefined && remaining > 0;

  const value = useMemo(
    () => ({
      blocked,
      retryAfterSeconds: limit?.retryAfterSeconds,
      remaining,
    }),
    [blocked, limit, remaining],
  );

  return <RateLimitContext.Provider value={value}>{children}</RateLimitContext.Provider>;
}

export function useRateLimit(): RateLimitContextValue {
  const context = useContext(RateLimitContext);
  if (!context) {
    throw new Error("useRateLimit must be used within RateLimitProvider");
  }
  return context;
}

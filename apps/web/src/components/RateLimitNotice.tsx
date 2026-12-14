import { useEffect, useState } from "react";
import type { ApiError } from "../api/errors";
import { currentRateLimitState } from "../api/ratelimitGate";
import { useRateLimit } from "../auth/ratelimit";
import { Alert } from "./Alert";
import { Button } from "./Button";

/** 429 提示使用发包门控所持的截止时间。 */
export function RateLimitNotice({ onRetry, error }: { onRetry?: () => void; error?: ApiError }) {
  const global = useRateLimit();
  const [now, setNow] = useState(Date.now);
  const path = error?.rateLimitPath;
  const scoped = path === undefined ? null : currentRateLimitState(now, path);
  const targetDeadline = scoped?.retryUntil ?? error?.personalRetryUntil;
  const deadline = targetDeadline !== undefined && targetDeadline > now ? targetDeadline : undefined;

  useEffect(() => {
    if (deadline === undefined) return;
    const timer = window.setTimeout(() => setNow(Date.now()), Math.min(1000, Math.max(0, deadline - Date.now())));
    return () => window.clearTimeout(timer);
  }, [deadline, now]);

  const scope = error?.rateLimitScope();
  const scopedWait = deadline === undefined ? 0 : Math.max(0, Math.ceil((deadline - now) / 1000));
  const remaining = Math.max(global.remaining, scopedWait);
  const blocked = global.blocked || scopedWait > 0;
  const hasWait = global.retryAfterSeconds !== undefined || (scope !== undefined && error?.retryAfterSeconds() !== undefined);

  return (
    <div className="state" role="alert">
      <p className="state__title">{scope ? error?.userMessage() : "后台请求过多，请稍后重试"}</p>
      {hasWait ? (
        <p aria-live="off">{blocked ? `${remaining} 秒后可重试` : "可以重试了"}</p>
      ) : (
        <p>请稍后手动重试。</p>
      )}
      {onRetry ? (
        <Button variant="secondary" onClick={onRetry} disabled={blocked}>
          重试
        </Button>
      ) : null}
    </div>
  );
}

/** 行内限流提示：有等待时间时展示倒计时，无等待时间由页面错误文案承载（不冻结入口）。 */
export function RateLimitAlert() {
  const { blocked, remaining } = useRateLimit();
  if (!blocked) {
    return null;
  }
  return <Alert kind="warning">后台请求过多，请稍后重试（约 {remaining} 秒）。</Alert>;
}

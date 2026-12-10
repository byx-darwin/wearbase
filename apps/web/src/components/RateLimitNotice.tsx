import { useRateLimit } from "../auth/ratelimit";
import { Alert } from "./Alert";
import { Button } from "./Button";

/** 429 限流提示（由全局 RateLimitProvider 驱动：共享截止时间与手动重试策略）。 */
export function RateLimitNotice({ onRetry }: { onRetry?: () => void }) {
  const { blocked, retryAfterSeconds, remaining } = useRateLimit();
  const hasWait = retryAfterSeconds !== undefined;

  return (
    <div className="state" role="alert">
      <p className="state__title">后台请求过多，请稍后重试</p>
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

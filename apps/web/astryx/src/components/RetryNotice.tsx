import { useEffect, useState } from 'react';
import { RateLimitError } from '../operations/model';

export function RetryNotice({ error, onRetry }: { error: unknown; onRetry: () => void | Promise<void> }) {
  const until = error instanceof RateLimitError ? error.retryAt : 0;
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!until) return;
    setNow(Date.now());
    const id = window.setInterval(() => {
      const current = Date.now();
      setNow(current);
      if (current >= until) window.clearInterval(id);
    }, 250);
    return () => window.clearInterval(id);
  }, [until]);
  if (!error) return null;
  const remaining = Math.max(0, Math.ceil((until - now) / 1000));
  return <div className="form-error retry-notice" role="alert">
    <span>{error instanceof Error ? error.message : String(error)}</span>
    {until > 0 && <button type="button" className="retry-control" disabled={remaining > 0} onClick={() => void onRetry()}>
      {remaining ? remaining + ' 秒后可重试' : '重新尝试'}
    </button>}
  </div>;
}

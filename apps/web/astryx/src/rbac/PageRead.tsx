import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { useDirectory } from '../data/store';
import { mockRequest } from '../mock/client';
import { RetryNotice } from '../components/RetryNotice';

export function PageRead({
  ruleId,
  children,
}: {
  ruleId: string;
  children: ReactNode;
}) {
  const { account } = useDirectory();
  const actor = account!.user.id;
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState<{ ok: boolean; error?: unknown }>();
  useEffect(() => {
    let active = true;
    const timer = window.setTimeout(() => {
      mockRequest('readPage', actor, ruleId).then(
        () => {
          if (active) setResult({ ok: true });
        },
        (error) => {
          if (active) setResult({ ok: false, error });
        },
      );
    }, 0);
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [actor, ruleId, attempt]);
  if (result?.ok) return children;
  if (result)
    return (
      <section className="panel empty">
        <h2>暂时无法读取</h2>
        <RetryNotice
          error={result.error}
          onRetry={() => {
            setResult(undefined);
            setAttempt((n) => n + 1);
          }}
        />
      </section>
    );
  return (
    <p role="status" className="loading-view">
      正在读取页面数据…
    </p>
  );
}

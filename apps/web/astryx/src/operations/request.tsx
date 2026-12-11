import { useEffect, useRef, useState } from 'react';
import { RetryNotice } from '../components/RetryNotice';

export function useOperation() {
  const [error, setError] = useState<unknown>(null);
  const [pending, setPending] = useState(false);
  const running = useRef(false);
  const retry = useRef<() => Promise<void>>(async () => {});
  const clear = () => setError(null);

  async function run<T>(request: () => Promise<T>, onSuccess: (value: T) => void) {
    if (running.current) return;
    running.current = true;
    setPending(true);
    setError(null);
    retry.current = () => run(request, onSuccess);
    try {
      onSuccess(await request());
    } catch (cause) {
      setError(cause);
    } finally {
      running.current = false;
      setPending(false);
    }
  }

  return { run, clear, pending, error, notice: <RetryNotice error={error} onRetry={() => retry.current()} /> };
}

// A page is remounted when the signed-in account changes. Deferring the first
// read lets React cancel a probe mount before it consumes a request.
export function useInitialRead(load: () => void) {
  const initial = useRef(load);
  useEffect(() => {
    const task = window.setTimeout(() => initial.current(), 0);
    return () => window.clearTimeout(task);
  }, []);
}

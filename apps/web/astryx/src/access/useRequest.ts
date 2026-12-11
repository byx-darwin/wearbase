import { useRef, useState } from 'react';

export function useRequest() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>();
  const pending = useRef(false);
  async function run(task: () => void | Promise<void>) {
    if (pending.current) return;
    pending.current = true;
    setBusy(true); setError(undefined);
    try { await task(); }
    catch (err) { setError(err); }
    finally { pending.current = false; setBusy(false); }
  }
  return { busy, error, run, clear: () => setError(undefined) };
}

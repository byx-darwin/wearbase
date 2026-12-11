import { RateLimitError } from '../operations/model';
import { storageKeys } from '../data/storageKeys';
import { mockPrefix, routes } from './routes';
import type { operations } from './handlers';
import type { workspace } from './workspace';

type Operation = keyof typeof operations;
type Workspace = ReturnType<typeof workspace>;
type Reply<T> = { result?: T; state?: Workspace; error?: string; retryAt?: number };

let snapshot: Workspace | undefined;
const updates = new EventTarget();
export const getWorkspace = () => snapshot;
export function subscribeWorkspace(refresh: () => void) {
  updates.addEventListener('change', refresh);
  return () => updates.removeEventListener('change', refresh);
}

export async function mockRequest<K extends Operation>(key: K, ...args: Parameters<typeof operations[K]>): Promise<Awaited<ReturnType<typeof operations[K]>>> {
  const [method, path] = routes[key];
  // Serialize optional positions without converting explicit nulls to undefined.
  const params = args.length ? JSON.stringify(args.map(value => ({ value }))) : undefined;
  const url = mockPrefix + path + (method === 'GET' && params ? '?' + new URLSearchParams({ args: params }) : '');
  const response = await fetch(url, {
    method, cache: 'no-store', credentials: 'same-origin',
    ...(method !== 'GET' ? { headers: { 'Content-Type': 'application/json' }, body: params ?? '[]' } : {}),
  });
  if (!response.headers.get('Content-Type')?.includes('application/json')) {
    throw new Error('Mock 接口未返回 JSON（HTTP ' + response.status + '）。');
  }
  const body: Reply<Awaited<ReturnType<typeof operations[K]>>> = await response.json();
  if (body.state && (!snapshot || body.state.revision > snapshot.revision)) {
    snapshot = body.state;
    updates.dispatchEvent(new Event('change'));
  }
  if (response.status === 429 && typeof body.retryAt === 'number') {
    const error = new RateLimitError(body.retryAt);
    throw Object.assign(error, { message: body.error ?? error.message });
  }
  if (!response.ok) throw new Error(body.error ?? '请求失败（HTTP ' + response.status + '）。');
  return body.result as Awaited<ReturnType<typeof operations[K]>>;
}

export function refreshWorkspaceOnBrowserEvents() {
  // Same-tab writes carry an updated snapshot in their response. A tab only
  // reads storage event keys and refreshes its state through the same API.
  let queued = false;
  const refresh = () => {
    if (queued) return;
    queued = true;
    queueMicrotask(() => {
      queued = false;
      void mockRequest('workspace').catch(() => { /* Keep the last snapshot until the next request. */ });
    });
  };
  window.addEventListener('storage', event => {
    if (event.key === null || event.key === storageKeys.directory || event.key === storageKeys.session) refresh();
  });
  window.addEventListener('pageshow', event => { if (event.persisted) refresh(); });
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') refresh(); });
}

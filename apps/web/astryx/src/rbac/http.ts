import type { Directory } from '../data/model';
import { currentDirectory, demoRepository, readSessionNonce, reserveApiCall } from '../data/repository';
import { applicationOffers, applicationScopedApi } from './appScopes';
import { canUseApi, canUseRule } from './authorization';
import type { ApiResource } from './catalog';

const parameter = /^(?::(\w+)|\{(\w+)\})$/;
const safeValue = /^[A-Za-z0-9_.~-]+$/;

function concretePath(api: ApiResource, params: Record<string, string>) {
  return api.path
    .split('/')
    .map((segment) => {
      const match = segment.match(parameter);
      if (!match) return segment;
      const name = match[1] ?? match[2];
      const value = Object.hasOwn(params, name) ? params[name] : '';
      if (!safeValue.test(value) || value === '.' || value === '..') throw new Error('接口路径参数无效。');
      return value;
    })
    .join('/');
}

// Literal segments take precedence over parameters. Ambiguous matches fail
// closed so a broader catalog entry cannot authorize a more specific endpoint.
function resolveRoute(apis: ApiResource[], method: string, path: string) {
  const parts = path.split('/');
  const matches = apis
    .filter((api) => api.method === method)
    .flatMap((api) => {
      const pattern = api.path.split('/');
      if (
        pattern.length !== parts.length ||
        !pattern.every((part, i) => part === parts[i] || parameter.test(part))
      )
        return [];
      return [{ api, literals: pattern.filter((part) => !parameter.test(part)).length }];
    })
    .sort((a, b) => b.literals - a.literals);
  return matches.length && matches[0].literals !== matches[1]?.literals ? matches[0].api : undefined;
}

function authorized(data: Directory, id: string, params: Record<string, string>, userId: string) {
  const role = demoRepository.identity(data, userId)?.role;
  if (!canUseApi(data.catalog, role, id)) return false;
  const api = data.catalog.apis.find(item => item.id === id);
  if (!api) return false;
  if (!applicationScopedApi(api)) return true;
  return (
    canUseRule(data.catalog, role, 'apps.read') &&
    canUseApi(data.catalog, role, 'apps.open') &&
    applicationOffers(data.catalog.appCatalog, params.ak, id) &&
    !!role?.appGrants?.[params.ak]?.includes(id)
  );
}

export interface ApiRequest {
  params?: Record<string, string>;
  query?: URLSearchParams;
  body?: unknown;
  signal?: AbortSignal;
}

// For integrating a real same-origin API. The server authenticates the caller
// and performs its own authorization on the concrete endpoint and application.
export async function requestApi(id: string, options: ApiRequest = {}) {
  const directory = currentDirectory();
  const userId = demoRepository.sessionId();
  const params = { ...options.params };
  const api = directory.catalog.apis.find((item) => item.id === id);
  if (!api || !userId || !authorized(directory, id, params, userId)) throw new Error('当前角色无权调用此 API。');
  const path = concretePath(api, params);
  if (
    !path.startsWith('/') ||
    path.startsWith('//') ||
    resolveRoute(directory.catalog.apis, api.method, path)?.id !== id
  ) {
    throw new Error('接口路径与已授权资源不匹配。');
  }
  const nonce = readSessionNonce();
  const checkCurrent = (data: Directory) => {
    const endpoint = data.catalog.apis.find(item => item.id === id);
    if (readSessionNonce() !== nonce || !authorized(data, id, params, userId) ||
        endpoint?.method !== api.method || endpoint.path !== api.path ||
        resolveRoute(data.catalog.apis, api.method, path)?.id !== id) {
      throw new Error('会话、接口或权限已变更。');
    }
  };
  // Charge the same application and user quota as Mock operations, then send outside the lock.
  await reserveApiCall(id, userId, checkCurrent, applicationScopedApi(api) ? params.ak : undefined);
  checkCurrent(currentDirectory());
  const search = options.query?.toString();
  const response = await fetch(path + (search ? '?' + search : ''), {
    method: api.method,
    credentials: 'same-origin',
    redirect: 'error',
    signal: options.signal,
    ...(options.body !== undefined
      ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(options.body) }
      : {}),
  });
  checkCurrent(currentDirectory());
  if (!response.ok) throw new Error('接口请求失败（HTTP ' + response.status + '）。');
  return response;
}

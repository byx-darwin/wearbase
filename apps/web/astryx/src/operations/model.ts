import type { ApiResource } from '../rbac/catalog';
import { applicationScopedApi } from '../rbac/appScopes';
import { baseEndpoints, retiredPolicyApis, retiredStorageTestApis } from '../rbac/seeds';
export const localPublicEndpoints = [
  { code: 'access.apply', label: '提交开通申请' },
  { code: 'access.status', label: '查询申请进度' },
  { code: 'auth.enterprise', label: '核验企业身份' },
];

export const endpointRegistry = [...baseEndpoints, ...localPublicEndpoints];

export function isPublicOperation(operation: string) {
  return operation === 'auth.totp' || localPublicEndpoints.some(endpoint => endpoint.code === operation);
}

export function operationCounterScope(id: string, api?: ApiResource): 'public' | 'application' | 'system' {
  if (isPublicOperation(id)) return 'public';
  if (id === 'apps.open' || (api && applicationScopedApi(api))) return 'application';
  return 'system';
}

export function limitEndpoints(apis: readonly ApiResource[]) {
  // Older catalogs could contain an ID used by a local public operation.
  // Both paths use the same operation ID. Show its local entry just once.
  const localIds = new Set(localPublicEndpoints.map(endpoint => endpoint.code));
  return [
    ...apis.filter(api => !localIds.has(api.id)).map(api => ({ code: api.id, label: api.description })),
    ...localPublicEndpoints,
  ];
}

export function operationLabel(operation: string) {
  return endpointRegistry.find(item => item.code === operation)?.label ?? retiredPolicyApis.get(operation)
    ?? retiredStorageTestApis.get(operation.replace(/^(?:template\.)+/, ''))?.label ?? operation;
}

export const auditPageSize = 10;

export interface AuditEvent {
  requestId: string;
  actor: string | null;
  target: string;
  operation: string;
  outcome: 'success' | 'rejected';
  time: number;
}

// Snapshot records keep their original scope so earlier configurations remain readable.
type StoredScope = 'endpoint' | 'personal';
export interface Quota { windowSeconds: number; maxRequests: number }
export const defaultQuota: Readonly<Quota> = { windowSeconds: 60, maxRequests: 100 };
interface Rule {
  scope: StoredScope;
  id: string;
  quota: Quota | null;
  revision: number;
}
type QuotaContext = { appId: string | null; userId: string | null };
const publicContext: QuotaContext = { appId: null, userId: null };

interface Window extends Partial<QuotaContext> {
  scope: StoredScope;
  id: string;
  used: number;
  until: number;
}

interface DefaultRule { quota: Quota; revision: number }

export interface OpsState {
  events: AuditEvent[];
  rules: Rule[];
  windows: Window[];
  defaultRule: DefaultRule;
}

export function createOpsState(previous?: OpsState): OpsState {
  const savedDefault = previous?.defaultRule;
  return {
    defaultRule: savedDefault && validQuota(savedDefault.quota) && Number.isSafeInteger(savedDefault.revision) && savedDefault.revision >= 0
      ? savedDefault : { quota: { ...defaultQuota }, revision: 0 },
    events: previous?.events ?? [],
    rules: previous?.rules.filter(rule => rule.scope !== 'endpoint' || !retiredPolicyApis.has(rule.id)) ?? [],
    windows: previous?.windows.filter(window => window.scope !== 'endpoint' || !retiredPolicyApis.has(window.id)) ?? [],
  };
}

export class RateLimitError extends Error {
  readonly retryAt: number;

  constructor(retryAt: number) {
    super('接口请求额度已用完，请在窗口结束后重试。');
    this.name = 'RateLimitError';
    this.retryAt = retryAt;
  }
}

export function recentEvents(ops: OpsState, now = Date.now()) {
  const cutoff = now - 90 * 24 * 60 * 60 * 1000;
  return ops.events.filter(event => event.time >= cutoff).slice(0, 1000);
}

export function recordEvent(ops: OpsState, event: AuditEvent) {
  ops.events.unshift(event);
  ops.events = recentEvents(ops, event.time);
}

function checkRevision(revision: number, expected: number) {
  if (revision !== expected) throw new Error('配置已更新，请重新读取后核对并保存。');
}

export function getRule(ops: OpsState, id: string) {
  const rule = ops.rules.find(item => item.scope === 'endpoint' && item.id === id);
  return {
    quota: rule?.quota ?? ops.defaultRule.quota,
    custom: Boolean(rule?.quota),
    revision: rule?.revision ?? 0,
  };
}

function validQuota(quota: Quota) {
  return Boolean(quota) && Number.isSafeInteger(quota.windowSeconds) && quota.windowSeconds >= 1
    && quota.windowSeconds <= 3600 && Number.isSafeInteger(quota.maxRequests)
    && quota.maxRequests >= 1 && quota.maxRequests <= 1000000;
}

function requireQuota(quota: Quota) {
  if (!validQuota(quota)) throw new Error('窗口时长须为 1 至 3600 秒，最大请求数须为 1 至 1,000,000 之间的整数。');
}

export function setDefaultQuota(ops: OpsState, quota: Quota, expected: number) {
  const current = ops.defaultRule;
  checkRevision(current.revision, expected);
  requireQuota(quota);
  if (quota.windowSeconds === current.quota.windowSeconds && quota.maxRequests === current.quota.maxRequests) return;

  const overrides = new Set(ops.rules.filter(rule => rule.scope === 'endpoint' && rule.quota).map(rule => rule.id));
  ops.defaultRule = { quota: { windowSeconds: quota.windowSeconds, maxRequests: quota.maxRequests }, revision: current.revision + 1 };
  ops.windows = ops.windows.filter(window => window.scope !== 'endpoint' || overrides.has(window.id));
}

export function setRule(ops: OpsState, id: string, quota: Quota | null, expected: number, apis?: readonly ApiResource[]) {
  const endpoints = apis ? limitEndpoints(apis) : endpointRegistry;
  if (!endpoints.some(item => item.code === id)) {
    throw new Error('请选择有效的限流对象。');
  }
  const rule = getRule(ops, id);
  checkRevision(rule.revision, expected);
  if (quota !== null) requireQuota(quota);
  const matches = (item: { scope: StoredScope; id: string }) => item.scope === 'endpoint' && item.id === id;
  ops.rules = ops.rules.filter(item => !matches(item));
  // A removed rule retains its revision so an older draft cannot recreate it.
  ops.rules.push({ scope: 'endpoint', id, quota, revision: rule.revision + 1 });
  ops.windows = ops.windows.filter(item => !matches(item));
  return getRule(ops, id);
}

// A fixed window starts with the first request for each application, user and API.
export function consumeQuota(ops: OpsState, operation: string, now: number, context = publicContext) {
  const { quota } = getRule(ops, operation);
  const active = ops.windows.filter(item => item.until > now);
  const { appId, userId } = context;
  const window = active.find(item => item.scope === 'endpoint' && item.id === operation && item.appId === appId && item.userId === userId);
  if (window) {
    if (window.used >= quota.maxRequests) throw new RateLimitError(window.until);
    window.used++;
  } else {
    active.push({ scope: 'endpoint', id: operation, appId, userId, used: 1, until: now + quota.windowSeconds * 1000 });
  }
  ops.windows = active;
}

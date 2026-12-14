import { activeDeviceReplacement } from '../security/profileDevice';
import { currentDirectory, demoRepository, readSessionNonce, transaction, updateOwnProfile } from '../data/repository';
import type { Directory } from '../data/model';
import { userView } from '../data/model';
import { canUseApi, pageDefinition } from '../rbac/authorization';
import { getRule, setDefaultQuota, setRule, limitEndpoints, recentEvents, auditPageSize } from '../operations/model';
import type { Quota } from '../operations/model';

function allowedRead<T>(actor: string, operation: string, permission: string, select: (data: Directory) => T) {
  return transaction(operation, actor, (data, can) => {
    if (!can(permission)) throw new Error('当前账号缺少此操作的权限。');
    return select(data);
  });
}

export function readPage(actor: string, ruleId: string) {
  // Treat the role's route as input. The Mock resolves its own operation and
  // permission requirements from the catalog.
  const rule = currentDirectory().catalog.rules.find(item => item.id === ruleId);
  const page = rule && pageDefinition(rule);
  if (!page || !['dashboard', 'users', 'permissions'].includes(page.component)) throw new Error('页面不存在。');
  return transaction(page.readApi, actor, (data, can) => {
    const latest = data.catalog.rules.find(item => item.id === ruleId);
    if (!latest || pageDefinition(latest)?.id !== page.id || !can(ruleId) || !can(page.id)) {
      throw new Error('当前账号无权读取此页面。');
    }
  });
}

export function readPersonalProfile() {
  const data = currentDirectory();
  const account = demoRepository.identity(data, demoRepository.sessionId());
  if (!account) throw new Error('会话已变更，请重新登录。');
  const { user } = account;
  return {
    user: userView(user, data.departments), roleName: account.role.name, email: user.profileEmail ?? null,
    device: {
      bound: Boolean(data.authenticators[user.id]),
      canReplace: Boolean(activeDeviceReplacement(user, readSessionNonce())),
    },
  };
}

function profileEmail(value: unknown) {
  const email = typeof value === 'string' ? value.trim() : '';
  const pattern = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/i;
  if (email.length > 254 || !pattern.test(email)) throw new Error('请输入有效的邮箱地址。');
  return email;
}

export function sendProfileEmailCode(address: string) {
  return updateOwnProfile((user, sessionNonce) => {
    const email = profileEmail(address);
    if (user.profileEmail === email) throw new Error('此邮箱已绑定。');
    const code = String(crypto.getRandomValues(new Uint32Array(1))[0] % 1_000_000).padStart(6, '0');
    const expiresAt = Date.now() + 5 * 60_000;
    user.emailVerification = { email, code, sessionNonce, expiresAt };
    return { demoCode: code };
  });
}

export function confirmProfileEmail(address: string, code: string) {
  return updateOwnProfile((user, sessionNonce) => {
    const email = profileEmail(address);
    const verification = user.emailVerification;
    if (!verification || verification.sessionNonce !== sessionNonce ||
        verification.email !== email || verification.expiresAt <= Date.now()) {
      throw new Error('验证码已失效，请重新发送。');
    }
    if (verification.code !== code) throw new Error('验证码不正确。');
    user.profileEmail = email;
    delete user.emailVerification;
    return { email };
  });
}

export function listRoles(actor: string) {
  return allowedRead(actor, 'roles.list', 'roles.read', () => true);
}

export function exportUsers(actor: string, ids: string[]) {
  return transaction('users.export', actor, (data, can) => {
    if (!can('users.read') || !can('users.export')) throw new Error('当前账号缺少导出权限。');
    return { users: data.users.filter(user => ids.includes(user.id)).map(user => userView(user, data.departments)), roles: data.roles };
  });
}

export interface AuditFilters {
  requestId: string;
  actor: string;
  operation: string;
  outcome: string;
  from: string;
  to: string;
}

export function auditList(actor: string, filters: AuditFilters, requested: number, requestedPageSize = auditPageSize) {
  return allowedRead(actor, 'audit.list', 'audit.read', data => {
    const from = filters.from ? new Date(filters.from).getTime() : -Infinity;
    const to = filters.to ? new Date(filters.to).getTime() + 59999 : Infinity;
    if (from > to) throw new Error('开始时间须早于或等于结束时间。');
    const id = filters.requestId.trim().toLowerCase();
    const operator = filters.actor.trim();
    const events = recentEvents(data.ops).filter(event =>
      (!id || event.requestId.toLowerCase().includes(id)) && (!operator || event.actor === operator) &&
      (!filters.operation || event.operation === filters.operation) &&
      (!filters.outcome || event.outcome === filters.outcome) && event.time >= from && event.time <= to);
    const size = requestedPageSize === 20 || requestedPageSize === 50 ? requestedPageSize : auditPageSize;
    const page = Number.isInteger(requested) ? Math.max(1, requested) : 1;
    const current = Math.min(page, Math.max(1, Math.ceil(events.length / size)));
    const rows = events.slice((current - 1) * size, current * size).map(event => ({
      ...event, actorName: data.users.find(user => user.id === event.actor)?.name ?? (event.actor || '未登录'),
    }));
    return { rows, total: events.length, current };
  });
}

function limitView(data: Directory) {
  return {
    defaults: data.ops.defaultRule,
    endpoint: limitEndpoints(data.catalog.apis).map(({ code: id, label: name }) => ({
      id, name, rule: getRule(data.ops, id),
    })),
  };
}

export function listLimits(actor: string) {
  return allowedRead(actor, 'limits.read', 'limits.manage', limitView);
}

export function saveDefaultLimit(actor: string, quota: Quota, revision: number) {
  return transaction('limits.set', actor, (data, can) => {
    const role = demoRepository.identity(data, actor)?.role;
    if (!can('limits.manage') || !canUseApi(data.catalog, role, 'limits.read')) {
      throw new Error('当前账号缺少此操作的权限。');
    }
    setDefaultQuota(data.ops, quota, revision);
    return limitView(data);
  }, '默认额度');
}

export function readLimit(actor: string, scope: 'endpoint', id: string) {
  return allowedRead(actor, 'limits.read', 'limits.manage', data => {
    if (scope !== 'endpoint') throw new Error('请选择接口限流对象。');
    const key = id.trim();
    const endpoint = limitEndpoints(data.catalog.apis).find(item => item.code === key);
    if (!endpoint) throw new Error('所选接口已删除，请重新选择。');
    return { id: key, name: endpoint.label, rule: getRule(data.ops, key) };
  });
}

export function saveLimit(actor: string, scope: 'endpoint', id: string, quota: Quota | null, revision: number) {
  return transaction('limits.set', actor, (data, can) => {
    if (!can('limits.manage')) throw new Error('当前账号缺少此操作的权限。');
    if (scope !== 'endpoint') throw new Error('请选择接口限流对象。');
    return setRule(data.ops, id, quota, revision, data.catalog.apis);
  }, '接口 ' + id);
}

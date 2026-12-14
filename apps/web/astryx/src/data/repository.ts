import { loadIntegrationSettings } from '../integrations/model';
import { seedDepartments } from '../departments/model';
import { createSeedCatalog, dictionaryButtons, installApplicationCatalog, appCatalogOperations, appCatalogId, installEnterpriseSetup, enterpriseSetupOperation, installDepartmentCatalog, departmentOperations, departmentResourceId, installIntegrationCatalog, installSmsVerificationApi, installIntegrationPages, integrationResources, integrationResourceId, retiredPolicyApis, retiredStorageTestApis } from '../rbac/seeds';
import { migrateRole, canUseRule, canUseApi, systemAdmin } from '../rbac/authorization';
import { createBusinessState, allAppGrants } from '../rbac/appScopes';
import { canGrantRole, canReassignMember, createRole, saveRoleGrants } from '../rbac/roles';
import { withDirectoryLock, directoryLockMemoryOnly } from './directoryLock';
import { createDemoDirectory } from './model';
import { seedApprovalExamples } from '../access/approvalExamples';
import { clearEnterpriseFlow } from '../access/proof';
import { historicalEnterpriseIdentity, isEnterpriseProvider } from '../access/identity';
import { consumeQuota, createOpsState, isPublicOperation, recordEvent } from '../operations/model';
import { useFreshCode } from '../security/verification';
import { storageKeys } from './storageKeys';
import type { Directory, Permission, Role, User, UserFields } from './model';

const { directory: directoryKey, session: sessionKey } = storageKeys;
export const demoAccounts = ['1', '2', '6'];
const changed = new EventTarget();
let memoryOnly = false;
const fallback = new Map<string, string>();
const isMemoryOnly = () => memoryOnly || directoryLockMemoryOnly();

function read(key: string) {
  if (!isMemoryOnly()) {
    try {
      const value = localStorage.getItem(key);
      if (value === null) fallback.delete(key);
      else fallback.set(key, value);
      return value;
    } catch { memoryOnly = true; }
  }
  return fallback.get(key) ?? null;
}

function write(key: string, value: string | null) {
  // A tab may lose the shared directory lock after signing in. Discard only
  // its previously observed persistent session when switching or logging out.
  if (key === sessionKey && isMemoryOnly()) {
    const prior = fallback.get(key);
    try {
      if (prior && localStorage.getItem(key) === prior) localStorage.removeItem(key);
    } catch { /* This tab already uses its in-memory session. */ }
  }
  if (value === null) fallback.delete(key);
  else fallback.set(key, value);
  if (!isMemoryOnly()) {
    try {
      if (value === null) localStorage.removeItem(key);
      else localStorage.setItem(key, value);
    } catch { memoryOnly = true; }
  }
  changed.dispatchEvent(new Event('change'));
}

let lastDirectory: string | null | undefined;
let directory: Directory = createDemoDirectory();

// Persisted v1 catalogs allowed custom rules to use any of the three new IDs.
function addDictionaryActions(data: Directory) {
  const catalog = data.catalog;
  const seeds = createSeedCatalog();
  const reserved = new Set([...catalog.rules.map(rule => rule.id), ...data.roles.flatMap(role => role.permissions)]);
  for (const [id] of dictionaryButtons) {
    let assigned = id;
    while (reserved.has(assigned)) assigned = 'template.' + assigned;
    if (assigned !== id) (catalog.dictionaryIds ??= {})[id] = assigned;
    catalog.rules.push({ ...seeds.rules.find(rule => rule.id === id)!, id: assigned });
  }
}

function retireBusinessVerification(data: Directory) {
  const { catalog } = data;
  const obsoleteMenus = catalog.rules.filter(rule => rule.type === 'menu' && rule.component === 'policies');
  const removed = new Set(obsoleteMenus.map(rule => rule.id));
  const oldPaths = new Set(obsoleteMenus.map(rule => rule.path));
  for (const rule of catalog.rules) {
    if (rule.parentId && removed.has(rule.parentId)) removed.add(rule.id);
  }
  catalog.rules = catalog.rules.filter(rule => !removed.has(rule.id));
  for (const rule of catalog.rules) {
    if (rule.redirect && oldPaths.has(rule.redirect)) delete rule.redirect;
  }
  catalog.apis = catalog.apis.filter(api => !retiredPolicyApis.has(api.id));
  for (const role of data.roles) {
    role.permissions = role.permissions.filter(id => !removed.has(id));
    role.apiIds = role.apiIds?.filter(id => !retiredPolicyApis.has(id));
  }
}

function retireStorageTests(data: Directory) {
  const { catalog } = data;
  const actionCode = 'storage.test';
  const actionId = integrationResourceId(catalog, actionCode);
  const storageId = integrationResourceId(catalog, integrationResources.storage.rule.read);
  const locationsId = integrationResourceId(catalog, 'storage.locations.read');
  const action = catalog.rules.find(rule => rule.id === actionId && rule.type === 'button'
    && (rule.parentId === storageId || rule.parentId === locationsId));
  if (action) {
    catalog.rules = catalog.rules.filter(rule => rule !== action);
    delete catalog.integrationIds?.[actionCode];
  }

  const retiredIds = new Set<string>();
  for (const [code, { method }] of retiredStorageTestApis) {
    if (method === 'DELETE' && (catalog.schemaVersion ?? 1) < 9) continue;
    const id = integrationResourceId(catalog, code);
    if (catalog.apis.some(api => api.id === id && api.method === method && /^\/api\/storage\/objects(?:-template)*$/.test(api.path))) {
      retiredIds.add(id);
      delete catalog.integrationIds?.[code];
    }
  }

  catalog.apis = catalog.apis.filter(api => !retiredIds.has(api.id));
  for (const role of data.roles) {
    const permissions = action ? role.permissions.filter(id => id !== actionId) : role.permissions;
    const apiIds = role.apiIds?.filter(id => !retiredIds.has(id));
    if (permissions.length === role.permissions.length && apiIds?.length === role.apiIds?.length) continue;
    Object.assign(role, { permissions, apiIds, revision: (role.revision ?? 0) + 1 });
  }
  if (data.ops) {
    const active = (item: { scope: string; id: string }) => item.scope !== 'endpoint' || !retiredIds.has(item.id);
    data.ops.rules = data.ops.rules.filter(active);
    data.ops.windows = data.ops.windows.filter(active);
  }
}

function upgradeCatalog(data: Directory) {
  const catalog = data.catalog;
  if (!catalog || ((catalog.schemaVersion ?? 1) >= 11 && catalog.appCatalog && catalog.enterpriseSetupId && catalog.departmentIds && catalog.integrationIds)) return;
  if ((catalog.schemaVersion ?? 1) < 2) addDictionaryActions(data);
  if ((catalog.schemaVersion ?? 1) < 3) {
    const section = catalog.rules.find(rule => rule.id === 'group.organization' && rule.type === 'directory');
    if (section?.title === '组织管理') section.title = '系统管理';
  }
  if (!catalog.appCatalog) installApplicationCatalog(catalog, data.roles.flatMap(role => [
    ...role.permissions, ...(role.apiIds ?? []),
  ]));
  if (!catalog.enterpriseSetupId) installEnterpriseSetup(catalog, data.roles.flatMap(role => role.apiIds ?? []));
  if (!catalog.departmentIds) installDepartmentCatalog(catalog, data.roles.flatMap(role => [...role.permissions, ...(role.apiIds ?? [])]));
  const integrationIds = data.roles.flatMap(role => [...role.permissions, ...(role.apiIds ?? [])]);
  if (!catalog.integrationIds) installIntegrationCatalog(catalog, integrationIds);
  else {
    if ((catalog.schemaVersion ?? 1) < 11) retireStorageTests(data);
    if ((catalog.schemaVersion ?? 1) < 9) installSmsVerificationApi(catalog, integrationIds);
  }
  if ((catalog.schemaVersion ?? 1) < 10) installIntegrationPages(catalog, data.roles);
  if ((catalog.schemaVersion ?? 1) < 8) retireBusinessVerification(data);
  catalog.schemaVersion = 11;
  catalog.revision++;
}

export function currentDirectory() {
  const raw = read(directoryKey);
  if (raw === lastDirectory) return directory;
  lastDirectory = raw;
  try {
    const parsed: Directory | null = raw ? JSON.parse(raw) : null;
    if (parsed && Array.isArray(parsed.users) && Array.isArray(parsed.roles)) {
      upgradeCatalog(parsed);
      const catalog = parsed.catalog ?? createSeedCatalog();
      const applications = parsed.applications ?? [];
      const priorAccounts = new Map(applications.flatMap(app =>
        app.status === 'approved' && app.userId ? [[app.userId, app.identity ?? historicalEnterpriseIdentity(app.subject)] as const] : []));
      const previousModes = new Set([
        ...applications.map(app => (app.identity ?? historicalEnterpriseIdentity(app.subject)).provider),
        ...parsed.users.flatMap(user => user.enterprise ? [user.enterprise.provider] : []),
      ].filter(isEnterpriseProvider));
      const historicalMode = previousModes.size === 1 ? [...previousModes][0] : null;
      const enterpriseMode = parsed.enterpriseMode === undefined ? historicalMode
        : isEnterpriseProvider(parsed.enterpriseMode) ? parsed.enterpriseMode : null;
      const departments = parsed.departments ?? seedDepartments(parsed.users, applications);
      directory = {
        enterpriseMode,
        users: parsed.users.map(user => {
          const enterprise = priorAccounts.get(user.id);
          return enterprise && !user.enterprise ? { ...user, enterprise } : user;
        }),
        catalog, business: createBusinessState(catalog.appCatalog, parsed.business),
        roles: parsed.roles.map(role => migrateRole({
          ...role, appGrants: systemAdmin(role) ? allAppGrants(catalog.appCatalog) : role.appGrants ?? {},
        }, catalog, !parsed.catalog)),
        applications,
        departments,
        integrations: loadIntegrationSettings(parsed.integrations),
        approvalExamplesInitialized: parsed.approvalExamplesInitialized,
        authenticators: parsed.authenticators ?? {},
        verificationSteps: parsed.verificationSteps ?? {},
        ops: createOpsState(parsed.ops),
      };
      seedApprovalExamples(directory);
      return directory;
    }
  } catch { /* Recover a damaged demo snapshot with the original records. */ }
  directory = createDemoDirectory();
  return directory;
}

function identity(data: Directory, id: string | null) {
  const user = data.users.find(item => item.id === id && item.status === 'active');
  if (user?.enterprise && user.enterprise.provider !== data.enterpriseMode) return null;
  const role = user && data.roles.find(item => item.id === user.roleId);
  return user && role && role.enabled !== false ? { user, role } : null;
}

function subscribe(notify: () => void) {
  function onStorage(event: StorageEvent) {
    if (event.key === null || event.key === directoryKey || event.key === sessionKey) notify();
  }
  const onVisibility = () => { if (document.visibilityState === 'visible') notify(); };
  window.addEventListener('pageshow', notify);
  document.addEventListener('visibilitychange', onVisibility);
  changed.addEventListener('change', notify);
  window.addEventListener('storage', onStorage);
  return () => {
    window.removeEventListener('pageshow', notify);
    document.removeEventListener('visibilitychange', onVisibility);
    changed.removeEventListener('change', notify);
    window.removeEventListener('storage', onStorage);
  };
}

interface SessionRecord { userId: string; nonce: string }

function session(): SessionRecord | null {
  const value = read(sessionKey);
  if (!value) return null;
  // Earlier versions persisted just the demo user ID.
  if (!value.startsWith('{')) return { userId: value, nonce: value };
  try {
    const stored = JSON.parse(value) as SessionRecord;
    return typeof stored.userId === 'string' && typeof stored.nonce === 'string' ? stored : null;
  } catch { return null; }
}

export function readSessionNonce() { return session()?.nonce ?? ''; }

export function setSession(id: string, validate?: (data: Directory, nextNonce: string) => void) {
  return withDirectoryLock(directoryKey, async () => {
    const data = structuredClone(currentDirectory());
    const account = identity(data, id);
    if (!account) throw new Error('当前账号无法登录。');
    const nonce = newId();
    delete account.user.authenticatorReplacement;
    validate?.(data, nonce);
    account.user.lastSeen = new Date(Date.now()).toISOString();
    const nextSession = JSON.stringify({ userId: id, nonce });
    clearEnterpriseFlow();
    write(directoryKey, JSON.stringify(data));
    write(sessionKey, nextSession);
  });
}

export function updateOwnProfile<T>(update: (user: Directory['users'][number], sessionNonce: string, data: Directory) => T | Promise<T>) {
  const started = session();
  return withDirectoryLock(directoryKey, async () => {
    const active = session();
    if (!started || !active || started.userId !== active.userId || started.nonce !== active.nonce) {
      throw new Error('会话已变更，请重新登录。');
    }
    const data = structuredClone(currentDirectory());
    const account = identity(data, active.userId);
    if (!account) throw new Error('会话已变更，请重新登录。');
    const result = await update(account.user, active.nonce, data);
    if (active.nonce !== readSessionNonce()) throw new Error('会话已变更，请重新登录。');
    write(directoryKey, JSON.stringify(data));
    return result;
  });
}

async function login(id: string, code?: string) {
  if (!demoAccounts.includes(id)) return '该演示账号当前无法登录。';
  try {
    const secret = currentDirectory().authenticators[id];
    const requireSameDevice = (data: Directory) => {
      if (data.authenticators[id] !== secret) throw new Error('登录验证器已变更，请重新输入动态码。');
    };
    if (secret) {
      if (typeof code !== 'string' || !/^\d{6}$/.test(code)) return '请输入验证器显示的 6 位动态码。';
      await transaction('auth.totp', null, async data => {
        requireSameDevice(data);
        if (!identity(data, id)) throw new Error('当前账号无法登录。');
        await useFreshCode(data, id, secret, code);
      }, id);
    }
    await setSession(id, requireSameDevice);
  } catch (cause) {
    return cause instanceof Error ? cause.message : '登录失败，请重试。';
  }
}

type Access = (permission: Permission) => boolean;
// Keep quota usage and the audit result in the same write as each mutation.
const audited = new Set(['users.assign', 'users.save', 'roles.add', 'roles.permissions',
  'roles.update', 'roles.delete', 'catalog.rules.save', 'catalog.rules.remove', 'catalog.apis.save', 'catalog.apis.remove',
  'messages.edit', 'messages.publish', 'messages.retry', 'purchases.edit', 'purchases.publish', 'diagnostics.configure', 'diagnostics.test',
  'access.apply', 'access.review', 'limits.set', 'auth.totp']);

const catalogWrites = Object.values(appCatalogOperations).filter(id => id !== appCatalogOperations.read);
type DirectoryChange<T> = (data: Directory, can: Access) => T | Promise<T>;

export function transaction<T>(operation: string, actor: string | null, change: DirectoryChange<T>, target: string | { appId: string } = '') {
  const catalog = currentDirectory().catalog;
  const departmentWrite = Object.values(departmentOperations).some(id => id !== departmentOperations.list && departmentResourceId(catalog, id) === operation);
  const { storage, sms } = integrationResources;
  const integrationWrite = [storage.api.save, sms.api.save, sms.api.writeTest]
    .some(id => integrationResourceId(catalog, id) === operation);
  const recordOutcome = departmentWrite || integrationWrite || audited.has(operation) || operation === enterpriseSetupOperation(catalog) || catalogWrites.some(id => appCatalogId(catalog, id) === operation);
  return typeof target === 'string' ? runTransaction(operation, actor, change, target, recordOutcome)
    : runTransaction(operation, actor, change, target.appId, recordOutcome, target.appId);
}

// Quota is reserved locally before an HTTP request. Only the server knows its business outcome.
export function reserveApiCall(operation: string, actor: string, check: (data: Directory) => void, appId?: string) {
  return runTransaction(operation, actor, check, '', false, appId);
}

function runTransaction<T>(operation: string, actor: string | null, change: DirectoryChange<T>, target: string, recordOutcome: boolean, appId?: string) {
  const atStart = session();
  const run = async () => {
    const data = currentDirectory();
    const account = actor ? identity(data, session()?.userId ?? null) : null;
    const verifiedActor = account?.user.id === actor && atStart?.nonce === readSessionNonce() ? actor : null;
    const requestId = 'REQ-' + newId();
    const now = Date.now();
    const counted = structuredClone(data);
    const event = { requestId, actor: verifiedActor, operation, target, time: now };
    try {
      const application = verifiedActor && appId && data.catalog.appCatalog.apps.some(app => app.id === appId) ? appId : null;
      consumeQuota(counted.ops, operation, now, { appId: application, userId: verifiedActor });
      if (actor !== null && !verifiedActor) {
        throw new Error('会话已变更，请重新登录。');
      }
      if (actor !== null && !canUseApi(data.catalog, account?.role, operation)) throw new Error('当前角色无权调用该 API，或接口已停用。');
      if (actor === null) {
        if (!isPublicOperation(operation)) throw new Error('此操作需要登录。');
        const endpoint = data.catalog.apis.find(api => api.id === operation);
        if (endpoint && !endpoint.enabled) throw new Error('此接口已停用。');
      }
      const working = structuredClone(counted);
      const result = await change(working, permission => canUseRule(data.catalog, account?.role, permission));
      if (actor && atStart?.nonce !== readSessionNonce()) throw new Error('会话已变更，请重新登录。');
      if (recordOutcome) recordEvent(working.ops, { ...event, outcome: 'success' });
      write(directoryKey, JSON.stringify(working));
      return result;
    } catch (error) {
      // The draft may contain incomplete changes. Only persist quota usage and
      // an unsuccessful audit event, never the partially applied mutation.
      if (recordOutcome) recordEvent(counted.ops, { ...event, outcome: 'rejected' });
      write(directoryKey, JSON.stringify(counted));
      throw error;
    }
  };
  return withDirectoryLock(directoryKey, run);
}

function requireAccess(ok: boolean) {
  if (!ok) throw new Error('当前账号缺少此操作的权限。');
}

function newId() {
  return crypto.getRandomValues(new Uint32Array(4)).join('-');
}

export function validateUserFields(data: Pick<Directory, 'roles'>, fields: UserFields, original?: User) {
  const name = fields.name.trim();
  if (!name) throw new Error('请输入姓名。');
  if (!data.roles.some(role => role.id === fields.roleId && (role.enabled !== false || original?.roleId === role.id))) throw new Error('请选择有效角色。');
}

function saveUser(actor: string, fields: UserFields, original?: User) {
  const userId = original?.id ?? newId();
  return transaction(!original || fields.roleId !== original.roleId ? 'users.assign' : 'users.save', actor, (data, can) => {
    const current = original && data.users.find(item => item.id === original.id);
    if (original && (!current || current.name !== original.name ||
        current.roleId !== original.roleId || current.status !== original.status)) {
      throw new Error('成员资料已变更，请关闭侧栏后重新打开。');
    }
    requireAccess(can('users.read'));
    const name = fields.name.trim();
    const nextDepartment = fields.departmentId;
    const departmentChanged = nextDepartment !== undefined && nextDepartment !== (current?.departmentId ?? null);
    if (nextDepartment !== undefined && nextDepartment !== null && !data.departments.some(item => item.id === nextDepartment)) {
      throw new Error('所选部门已变更，请重新选择。');
    }
    if (departmentChanged && original && current?.departmentId !== original.departmentId) {
      throw new Error('成员所属部门已变更，请关闭侧栏后重新打开。');
    }
    if (!current || name !== current.name || departmentChanged) {
      requireAccess(can('users.write'));
      if (current && !canUseApi(data.catalog, identity(data, actor)?.role, 'users.save')) throw new Error('当前角色无权编辑成员资料。');
    }
    if (!current || fields.roleId !== current.roleId) {
      requireAccess(can('users.assign'));
      const authority = identity(data, actor)?.role;
      if (!canReassignMember(authority, actor, current, data.roles) ||
        !canGrantRole(authority, data.roles.find(role => role.id === fields.roleId))) {
        throw new Error('无法为此成员分配所选角色。');
      }
    }
    if (fields.status !== (current?.status ?? 'pending')) {
      requireAccess(can('users.disable') && canUseApi(data.catalog, identity(data, actor)?.role, 'users.save'));
    }
    validateUserFields(data, fields, current);
    const values = { name, roleId: fields.roleId, status: fields.status };
    if (current) {
      Object.assign(current, values);
      if (departmentChanged) {
        current.departmentId = nextDepartment;
        delete current.department;
      }
    } else data.users.unshift({ ...values, id: userId, departmentId: nextDepartment, lastSeen: '—', tone: 'mint' });
    if (!data.users.some(user => demoAccounts.includes(user.id) && user.roleId === 'admin' && user.status === 'active')) {
      throw new Error('请至少保留一个可登录的演示管理员。');
    }
  }, userId);
}

function savePermissions(actor: string, baseline: Role, next: Permission[]) {
  return saveRoleGrants(actor, baseline, next, baseline.apiIds ?? []);
}

export const demoRepository = {
  subscribe, currentDirectory, sessionId: () => session()?.userId ?? null, isMemoryOnly,
  identity, login, logout: () => { clearEnterpriseFlow(); write(sessionKey, null); }, saveUser, addRole: createRole, savePermissions,
};

import { enterpriseSetupPath } from '../access/identity';
import { getRule, localPublicEndpoints, setRule as setLimit } from '../operations/model';
import type { Directory } from '../data/model';
import { transaction } from '../data/repository';
import { builtinApi, builtinRule, dictionaryRuleId, integrationActionDirectory, pageDefinitions } from './seeds';
import { httpMethods } from './catalog';
import { canUseApi } from './authorization';
import type { ApiResource, Catalog, Rule } from './catalog';

const publicPaths = new Set([enterpriseSetupPath, '/login', '/login/callback', '/enterprise', '/access/apply', '/access/status', '/security/totp/setup', '/security/totp/verify']);
const recoveryRules = ['rules.read', 'rules.manage', 'apis.read', 'apis.manage'];
const recoveryApis = new Set(['catalog.rules.read', 'catalog.rules.save', 'catalog.rules.remove', 'catalog.apis.read', 'catalog.apis.save', 'catalog.apis.remove']);

export function readRules(actor: string) {
  return transaction('catalog.rules.read', actor, (data, can) => {
    if (!can('rules.read')) throw new Error('缺少查看规则权限。');
    return { resources: data.catalog.rules, revision: data.catalog.revision };
  });
}

export function readApis(actor: string) {
  return transaction('catalog.apis.read', actor, (data, can) => {
    if (!can('apis.read')) throw new Error('缺少查看 API 权限。');
    return { resources: data.catalog.apis, revision: data.catalog.revision };
  });
}

export type DictionaryAction = 'create' | 'edit' | 'delete';
export function dictionaryWriteApi(action: DictionaryAction) {
  return action === 'delete' ? 'catalog.rules.remove' : 'catalog.rules.save';
}

function changeCatalog(actor: string, kind: 'rules' | 'apis', action: 'save' | 'remove',
  id: string, revision: number, change: (data: Directory) => void, dictionaryAction?: DictionaryAction) {
  return transaction('catalog.' + kind + '.' + action, actor, (data, can) => {
    const read = dictionaryAction ? 'permissions.read' : kind + '.read';
    const write = dictionaryAction ? dictionaryRuleId(data.catalog, dictionaryAction) : kind + '.manage';
    if (!can(read) || !can(write)) {
      throw new Error('当前账号没有维护此资源的权限。');
    }
    if (dictionaryAction) {
      const roleId = data.users.find(user => user.id === actor)?.roleId;
      if (!canUseApi(data.catalog, data.roles.find(role => role.id === roleId), 'permissions.list')) {
        throw new Error('当前账号缺少读取权限字典的接口权限。');
      }
    }
    if (data.catalog.revision !== revision) throw new Error('资源目录已更新，请关闭后重新读取并核对。');
    change(data);
    data.catalog.revision++;
  }, id);
}

function checkId(resources: { id: string }[], id: string, originalId: string | null) {
  if (!/^[A-Za-z][A-Za-z0-9._:-]*$/.test(id) || Object.hasOwn(Object.prototype, id)) {
    throw new Error('标识须以字母开头，可使用字母、数字、点、下划线、冒号和短横线。');
  }
  if (originalId !== null && (originalId !== id || !resources.some(item => item.id === originalId))) {
    throw new Error('原资源不存在或标识已变更。');
  }
  if (originalId === null && resources.some(item => item.id === id)) throw new Error('标识已被使用。');
}

function normalizeRule(draft: Rule): Rule {
  const rule: Rule = {
    id: draft.id.trim(), title: draft.title.trim(), type: draft.type, parentId: draft.parentId || null,
    enabled: draft.enabled, order: draft.order, hidden: draft.type === 'button' ? false : draft.hidden, isDefault: draft.isDefault,
  };
  if (draft.description !== undefined) rule.description = draft.description.trim();
  if (rule.type === 'menu' && draft.permissionTitle?.trim()) rule.permissionTitle = draft.permissionTitle.trim();
  if (draft.icon?.trim()) rule.icon = draft.icon.trim();
  if (draft.locale?.trim()) rule.locale = draft.locale.trim();
  if (rule.type !== 'button' && draft.path?.trim()) rule.path = draft.path.trim();
  if (rule.type === 'directory' && draft.redirect?.trim()) rule.redirect = draft.redirect.trim();
  if (rule.type === 'menu' && draft.component?.trim()) rule.component = draft.component.trim();
  return rule;
}

function checkTree(catalog: Catalog) {
  const { rules } = catalog;
  const byId = new Map(rules.map(rule => [rule.id, rule]));
  for (const rule of rules) {
    const parent = rule.parentId === null ? undefined : byId.get(rule.parentId);
    if (rule.parentId && !parent) throw new Error('父级规则不存在。');
    const sharedDirectory = rule.type === 'button' ? integrationActionDirectory(catalog, rule.id) : undefined;
    const validButtonParent = parent?.type === 'menu' || (parent?.type === 'directory' && parent.id === sharedDirectory);
    if (rule.type === 'button' ? !validButtonParent : parent && parent.type !== 'directory') {
      throw new Error('按钮的父级须为菜单，菜单和目录的父级须为目录。');
    }
    const visited = new Set([rule.id]);
    for (let next = parent; next; next = next.parentId ? byId.get(next.parentId) : undefined) {
      if (visited.has(next.id)) throw new Error('父级关系不能形成循环。');
      visited.add(next.id);
    }
  }
  for (const id of recoveryRules) {
    for (let node = byId.get(id); node; node = node.parentId ? byId.get(node.parentId) : undefined) {
      if (!node.enabled || (node.type !== 'button' && node.hidden)) throw new Error('须保留规则与 API 的管理入口及其上级目录。');
    }
  }
}

function checkRedirects(rules: Rule[]) {
  const menuPaths = new Set(rules.filter(rule => rule.type === 'menu').map(rule => rule.path));
  for (const rule of rules) {
    if (rule.redirect && !menuPaths.has(rule.redirect)) throw new Error('重定向须指向已注册的菜单路径。');
  }
}

function checkFlags(...flags: boolean[]) {
  if (flags.some(flag => typeof flag !== 'boolean')) throw new Error('资源状态必须为布尔值。');
}

function checkRule(catalog: Catalog, rule: Rule, originalId: string | null) {
  checkId(catalog.rules, rule.id, originalId);
  checkFlags(rule.enabled, rule.hidden, rule.isDefault);
  const fixed = builtinRule(catalog, rule.id);
  if (fixed && (!originalId || fixed.type !== rule.type || fixed.component !== rule.component || (fixed.type === 'button' && fixed.parentId !== rule.parentId)
      || (fixed.type === 'menu' && fixed.path !== rule.path))) {
    throw new Error('内置规则的标识、类型和页面绑定不可变更。');
  }
  if (!rule.title || !Number.isSafeInteger(rule.order)) throw new Error('请填写规则名称与整数排序值。');
  if (!['directory', 'menu', 'button'].includes(rule.type)) throw new Error('请选择有效规则类型。');
  if (rule.type === 'menu' && (!rule.path || !pageDefinitions.some(page => page.component === rule.component))) {
    throw new Error('菜单需要站内路径与已注册的页面组件。');
  }
  if (rule.path) {
    if (!/^\/(?:[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*)?$/.test(rule.path) || publicPaths.has(rule.path.toLowerCase())) {
      throw new Error('请输入可用的站内路由路径。');
    }
    if (catalog.rules.some(item => item.id !== originalId && item.path?.toLowerCase() === rule.path!.toLowerCase())) {
      throw new Error('路由路径已被使用。');
    }
  }
}

function storeRule(data: Directory, rule: Rule, originalId: string | null) {
  checkRule(data.catalog, rule, originalId);
  const old = data.catalog.rules.find(item => item.id === originalId);
  data.catalog.rules = data.catalog.rules.filter(item => item.id !== originalId);
  if (old?.path && old.path !== rule.path) {
    for (const item of data.catalog.rules) if (item.redirect === old.path) item.redirect = rule.path;
  }
  data.catalog.rules.push(rule);
  checkTree(data.catalog);
  checkRedirects(data.catalog.rules);
}

export function saveRule(actor: string, draft: Rule, revision: number, originalId: string | null) {
  const rule = normalizeRule(draft);
  return changeCatalog(actor, 'rules', 'save', rule.id, revision, data => {
    storeRule(data, rule, originalId);
  });
}

function eraseRule(data: Directory, id: string) {
  if (builtinRule(data.catalog, id)) throw new Error('内置规则不可删除。');
  const rule = data.catalog.rules.find(item => item.id === id);
  if (!rule) throw new Error('规则不存在。');
  if (data.catalog.rules.some(item => item.parentId === id)) throw new Error('请先移除或迁移子规则。');
  data.catalog.rules = data.catalog.rules.filter(item => item.id !== id);
  if (rule.path) for (const other of data.catalog.rules) if (other.redirect === rule.path) delete other.redirect;
  for (const role of data.roles) {
    if (!role.permissions.includes(id)) continue;
    role.permissions = role.permissions.filter(permission => permission !== id);
    role.revision = (role.revision ?? 0) + 1;
  }
  checkRedirects(data.catalog.rules);
}

export function removeRule(actor: string, id: string, revision: number) {
  return changeCatalog(actor, 'rules', 'remove', id, revision, data => {
    eraseRule(data, id);
  });
}

export interface PermissionFields { id: string; name: string; description: string; parentId: string | null }

export function savePermission(actor: string, fields: PermissionFields, revision: number, originalId: string | null) {
  const id = fields.id.trim();
  const name = fields.name.trim();
  return changeCatalog(actor, 'rules', 'save', id, revision, data => {
    if (!name) throw new Error('请填写权限名称。');
    const old = originalId === null ? undefined : data.catalog.rules.find(rule => rule.id === originalId);
    if (originalId !== null && (!old || old.type === 'directory' || id !== originalId)) {
      throw new Error('权限不存在或权限码已变更。');
    }
    const rule: Rule = old ? { ...old } : {
      id, title: name, parentId: fields.parentId, type: 'button', order: 10, enabled: true, isDefault: false, hidden: false,
    };
    if (rule.type === 'menu') rule.permissionTitle = name;
    else rule.title = name;
    rule.description = fields.description;
    storeRule(data, normalizeRule(rule), originalId);
  }, originalId === null ? 'create' : 'edit');
}

export function deletePermission(actor: string, id: string, revision: number) {
  return changeCatalog(actor, 'rules', 'remove', id, revision, data => {
    if (data.catalog.rules.find(rule => rule.id === id)?.type !== 'button') {
      throw new Error('权限字典仅可删除自定义操作权限。');
    }
    eraseRule(data, id);
  }, 'delete');
}

function normalizedApiPath(path: string) {
  return path.replace(/\/(?:[{:][a-zA-Z_][\w]*}?)(?=\/|$)/g, '/:param');
}

export function saveApi(actor: string, draft: ApiResource, revision: number, originalId: string | null) {
  const api = { ...draft, id: draft.id.trim(), group: draft.group.trim(), description: draft.description.trim(),
    method: draft.method.trim().toUpperCase(), path: draft.path.trim() };
  return changeCatalog(actor, 'apis', 'save', api.id, revision, data => {
    checkId(data.catalog.apis, api.id, originalId);
    if (originalId === null && localPublicEndpoints.some(item => item.code === api.id)) {
      throw new Error('此标识已保留给内置公共操作。');
    }
    checkFlags(api.enabled, api.isDefault);
    const fixed = builtinApi(data.catalog, api.id);
    if (fixed && (!originalId || fixed.method !== api.method || fixed.path !== api.path)) throw new Error('内置 API 的标识、请求方法与路径不可变更。');
    if (!api.enabled && recoveryApis.has(api.id)) throw new Error('须保留规则与 API 的管理入口。');
    if (!api.group || !api.description) throw new Error('请填写 API 分组与说明。');
    if (!httpMethods.some(method => method === api.method) ||
        !/^\/(?:[\w.~-]+|:[A-Za-z_]\w*|\{[A-Za-z_]\w*\})(?:\/(?:[\w.~-]+|:[A-Za-z_]\w*|\{[A-Za-z_]\w*\}))*$/.test(api.path)
        || api.path.split('/').some(segment => segment === '.' || segment === '..')) throw new Error('请选择请求方法并填写有效接口路径。');
    const path = normalizedApiPath(api.path);
    if (data.catalog.apis.some(item => item.id !== originalId && item.method === api.method && normalizedApiPath(item.path) === path)) {
      throw new Error('请求方法与接口路径重复。');
    }
    data.catalog.apis = data.catalog.apis.filter(item => item.id !== originalId);
    data.catalog.apis.push(api);
    if (originalId === null) {
      // A request queued behind a deletion can still record a rejected
      // attempt against the absent ID. Its window belongs to the old API.
      data.ops.windows = data.ops.windows.filter(item => item.scope !== 'endpoint' || item.id !== api.id);
    }
  });
}

export function removeApi(actor: string, id: string, revision: number) {
  return changeCatalog(actor, 'apis', 'remove', id, revision, data => {
    if (builtinApi(data.catalog, id)) throw new Error('内置 API 不可删除。');
    if (!data.catalog.apis.some(item => item.id === id)) throw new Error('API 资源不存在。');
    if (!localPublicEndpoints.some(item => item.code === id)) {
      // Clear its quota and active window. Keep the incremented revision so
      // even a draft of the default quota cannot edit a later API with this ID.
      setLimit(data.ops, id, null, getRule(data.ops, id).revision, data.catalog.apis);
    }
    data.catalog.apis = data.catalog.apis.filter(item => item.id !== id);
    for (const role of data.roles) {
      if (!role.apiIds?.includes(id)) continue;
      role.apiIds = role.apiIds.filter(apiId => apiId !== id);
      role.revision = (role.revision ?? 0) + 1;
    }
  });
}

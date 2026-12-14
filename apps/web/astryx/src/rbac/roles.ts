import type { Directory, Role, User } from '../data/model';
import { currentDirectory, transaction } from '../data/repository';
import { canUseApi, canUseRule, systemAdmin } from './authorization';
import { validateAppGrants } from './appScopes';
import { ruleTree } from './catalog';

export type Rule = Directory['catalog']['rules'][number];
export type AppGrants = Record<string, string[]>;
export interface RoleProfile { name: string; description: string; code: string; order: number; enabled: boolean }

export function canGrantRole(authority: Role | undefined, target: Role | undefined) {
  if (!authority || authority.enabled === false || !target || target.enabled === false) return false;
  return systemAdmin(authority) || (!target.system && Array.isArray(authority.grantableRoleIds) && authority.grantableRoleIds.includes(target.id));
}

export function canReassignMember(authority: Role | undefined, actor: string, member: User | undefined, roles: Role[]) {
  if (!authority || authority.enabled === false) return false;
  if (!member || systemAdmin(authority)) return true;
  if (member.id === actor) return false;
  const current = roles.find(role => role.id === member.roleId);
  if (!current) return false;
  if (current.system) return current.id === 'enterprise-unassigned';
  // A disabled role can still be removed from an existing member.
  return Array.isArray(authority.grantableRoleIds) && authority.grantableRoleIds.includes(current.id);
}

function actingRole(data: Directory, actor: string) {
  const user = data.users.find(item => item.id === actor);
  return data.roles.find(item => item.id === user?.roleId)!;
}

function writable(can: (permission: string) => boolean) {
  if (!can('roles.read') || !can('roles.write')) throw new Error('当前账号缺少角色管理权限。');
}

function currentRole(data: Directory, baseline: Role) {
  const role = data.roles.find(item => item.id === baseline.id);
  if (role?.system) throw new Error('内置系统角色受到保护。');
  if (!role || (role.revision ?? 0) !== (baseline.revision ?? 0)
    || JSON.stringify(role.permissions) !== JSON.stringify(baseline.permissions)
    || JSON.stringify(role.grantableRoleIds ?? []) !== JSON.stringify(baseline.grantableRoleIds ?? [])
    || JSON.stringify(role.apiIds ?? []) !== JSON.stringify(baseline.apiIds ?? [])
    || JSON.stringify(role.appGrants ?? {}) !== JSON.stringify(baseline.appGrants ?? {})) {
    throw new Error('角色已被其他操作更新，请重新打开并核对。');
  }
  return role;
}

function profile(data: Directory, fields: RoleProfile, roleId?: string): RoleProfile {
  const name = fields.name.trim();
  const code = fields.code.trim();
  const others = data.roles.filter(item => item.id !== roleId);
  if (!name || others.some(item => item.name === name)) throw new Error('请输入唯一的角色名称。');
  if (!code) throw new Error('请输入业务编码。');
  if (others.some(item => (item.code ?? item.id).toLowerCase() === code.toLowerCase())) throw new Error('业务编码已被使用。');
  if (!Number.isSafeInteger(fields.order)) throw new Error('排序须为整数。');
  if (typeof fields.enabled !== 'boolean') throw new Error('请选择有效的角色状态。');
  return { name, code, description: fields.description.trim(), order: fields.order, enabled: fields.enabled };
}

function enabledRules(rules: Rule[]) {
  const valid = new Set<string>();
  for (const { rule } of ruleTree(rules)) {
    if (rule.enabled && (!rule.parentId || valid.has(rule.parentId))) valid.add(rule.id);
  }
  return valid;
}

export function createRole(actor: string, name: string, description: string, code?: string, order = 100) {
  const id = crypto.getRandomValues(new Uint32Array(4)).join('-');
  return transaction('roles.add', actor, (data, can) => {
    writable(can);
    const values = profile(data, { name, description, code: code ?? 'role-' + id, order, enabled: true });
    const rules = data.catalog.rules;
    const active = enabledRules(rules);
    const permissions = withAncestors(rules.filter(rule => rule.isDefault && active.has(rule.id)).map(rule => rule.id), rules);
    const apiIds = data.catalog.apis.filter(api => api.isDefault && api.enabled).map(api => api.id);
    const role: Role = { id, ...values, revision: 1, permissions, apiIds, appGrants: {} };
    data.roles.push(role);
    return role;
  }, id);
}

export function updateRole(actor: string, baseline: Role, fields: RoleProfile) {
  return transaction('roles.update', actor, (data, can) => {
    writable(can);
    const role = currentRole(data, baseline);
    const authority = actingRole(data, actor);
    const admin = systemAdmin(authority);
    if (!admin && role.enabled === false && fields.enabled && authority.grantableRoleIds?.includes(role.id)) {
      throw new Error('无法通过启用角色扩大自己的授予范围。');
    }
    Object.assign(role, profile(data, fields, role.id), { revision: (role.revision ?? 0) + 1 });
    return role;
  }, baseline.id);
}

export function deleteRole(actor: string, baseline: Role) {
  return transaction('roles.delete', actor, (data, can) => {
    writable(can);
    const role = currentRole(data, baseline);
    if (data.users.some(user => user.roleId === role.id)) throw new Error('此角色仍有成员，请先调整成员角色。');
    if (data.roles.some(other => other.id !== role.id && other.grantableRoleIds?.includes(role.id))) {
      throw new Error('此角色仍在其他角色的授予范围内，请先调整授权。');
    }
    data.roles = data.roles.filter(item => item.id !== role.id);
  }, baseline.id);
}

export function withAncestors(ids: string[], rules: Rule[]) {
  const byId = new Map(rules.map(rule => [rule.id, rule]));
  const selected = new Set<string>();
  for (const id of ids) {
    let rule = byId.get(id);
    if (!rule) throw new Error('权限规则已删除，请重新读取。');
    while (rule && !selected.has(rule.id)) {
      selected.add(rule.id);
      rule = rule.parentId ? byId.get(rule.parentId) : undefined;
    }
  }
  return [...selected];
}

export function saveRoleGrants(actor: string, baseline: Role, permissions: string[], apiIds: string[],
  catalogRevision = currentDirectory().catalog.revision, appGrants: AppGrants = baseline.appGrants ?? {}, grantableRoleIds?: string[]) {
  return transaction('roles.permissions', actor, (data, can) => {
    writable(can);
    const role = currentRole(data, baseline);
    if (data.catalog.revision !== catalogRevision) throw new Error('资源目录已更新，请取消草稿并核对最新设置。');
    const next = withAncestors(permissions, data.catalog.rules);
    const apis = [...new Set(apiIds)];
    const active = enabledRules(data.catalog.rules);
    for (const id of next) {
      if (!active.has(id) && !role.permissions.includes(id)) throw new Error('无法新增已停用的规则。');
    }
    for (const id of apis) {
      const api = data.catalog.apis.find(item => item.id === id);
      if (!api || (!api.enabled && !role.apiIds?.includes(id))) throw new Error('请选择有效的接口。');
    }
    validateAppGrants(data.catalog.appCatalog, appGrants);
    const authority = actingRole(data, actor);
    if (grantableRoleIds !== undefined) {
      if (!systemAdmin(authority)) throw new Error('仅系统管理员可以配置可授予角色范围。');
      if (!Array.isArray(grantableRoleIds) || !grantableRoleIds.every(id => data.roles.some(target =>
        target.id === id && !target.system && (target.enabled !== false || role.grantableRoleIds?.includes(id))))) {
        throw new Error('请选择有效的可授予角色。');
      }
    }
    if (!systemAdmin(authority)) {
      const newRules = next.filter(id => !role.permissions.includes(id));
      const newApis = apis.filter(id => !role.apiIds?.includes(id));
      const outsideAuthority = newRules.some(id => !canUseRule(data.catalog, authority, id))
        || newApis.some(id => !canUseApi(data.catalog, authority, id))
        || Object.entries(appGrants).some(([app, caps]) =>
          (!role.appGrants?.[app] && !authority.appGrants?.[app]) ||
          caps.some(id => !role.appGrants?.[app]?.includes(id) && !authority.appGrants?.[app]?.includes(id)));
      if (outsideAuthority) throw new Error('无法新增当前管理员未持有的权限。');
      if ((newRules.includes('users.assign') || newApis.includes('users.assign'))
        && role.grantableRoleIds?.some(id => !authority.grantableRoleIds?.includes(id))) {
        throw new Error('无法启用超出当前管理员授予范围的角色分配权限。');
      }
    }
    if (grantableRoleIds !== undefined) role.grantableRoleIds = [...new Set(grantableRoleIds)];
    role.permissions = next;
    role.apiIds = apis;
    role.appGrants = Object.fromEntries(Object.entries(appGrants).map(([app, ids]) => [app, [...new Set(ids)]]));
    role.revision = (role.revision ?? 0) + 1;
    return role;
  }, baseline.id);
}

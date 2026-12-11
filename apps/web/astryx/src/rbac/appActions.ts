import type { Directory, Permission } from '../data/model';
import { canUseApi } from './authorization';
import { transaction } from '../data/repository';
import { applicationOffers } from './appScopes';
import type { BusinessApp, Capability } from './appScopes';

type Can = (permission: Permission) => boolean;
export type Group = keyof BusinessApp;

function scope(data: Directory, can: Can, actor: string, appId: string, capability?: Capability) {
  const user = data.users.find(user => user.id === actor && user.status === 'active');
  const role = user && data.roles.find(role => role.id === user.roleId && role.enabled !== false);
  const grants = role?.appGrants;
  const catalog = data.catalog.appCatalog;
  const app = catalog.apps.find(app => app.id === appId);
  if (!can('apps.read') || !canUseApi(data.catalog, role, 'apps.open') || !app || !grants || !Object.hasOwn(grants, appId)) {
    throw new Error('无权进入该应用。');
  }
  if (capability && (!applicationOffers(catalog, appId, capability) || !grants[appId].includes(capability))) throw new Error('当前角色缺少该应用的操作权限。');
  return { app: data.business[appId], role, grants: grants[appId], offered: app.capabilityIds };
}

export function openWorkspace(actor: string, appId: string) {
  return transaction('apps.open', actor, (data, can) => {
    const { app, role, grants, offered } = scope(data, can, actor, appId);
    const capabilities = offered.filter(id => grants.includes(id) && canUseApi(data.catalog, role, id));
    const revisions = Object.fromEntries((['messages', 'purchases', 'diagnostics'] as const)
      .filter(group => capabilities.some(capability => capability.startsWith(group + '.')))
      .map(group => [group, app[group].version]));
    return { capabilities, revisions };
  }, { appId });
}

export function readResource<K extends Group>(actor: string, appId: string, group: K) {
  const capability = (group + '.read') as Capability;
  return transaction(capability, actor, (data, can) => scope(data, can, actor, appId, capability).app[group], { appId });
}

export type Mutation = Exclude<Capability, 'messages.read' | 'purchases.read' | 'diagnostics.read'>;
export function changeResource(actor: string, appId: string, operation: Mutation, value: string, expected: number) {
  return transaction(operation, actor, (data, can) => {
    const { app } = scope(data, can, actor, appId, operation);
    const resource = app[operation.split('.')[0] as Group];
    if (resource.version !== expected) throw new Error('记录已更新，请刷新后核对。');
    let result = '已保存';
    switch (operation) {
      case 'messages.edit': {
        const text = value.trim();
        if (!text || text.length > 500) throw new Error('消息应为 1 至 500 字。');
        app.messages.draft = text;
        break;
      }
      case 'messages.publish':
        app.messages.published = app.messages.draft;
        app.messages.delivered = true;
        result = '消息已发布';
        break;
      case 'messages.retry':
        if (app.messages.delivered) throw new Error('该消息已送达。');
        app.messages.delivered = true;
        result = '已重新投递';
        break;
      case 'purchases.edit': {
        if (!/^(?:0|[1-9]\d{0,5})(?:\.\d{1,2})?$/.test(value)) throw new Error('请输入不超过两位小数的有效金额。');
        const cents = Math.round(Number(value) * 100);
        if (cents <= 0) throw new Error('价格必须大于零。');
        app.purchases.draftCents = cents;
        break;
      }
      case 'purchases.publish':
        app.purchases.publishedCents = app.purchases.draftCents;
        result = '价格已发布';
        break;
      case 'diagnostics.configure': {
        const threshold = Number(value);
        if (!Number.isInteger(threshold) || threshold < 1 || threshold > 60000) throw new Error('阈值须为 1 至 60000 毫秒的整数。');
        app.diagnostics.threshold = threshold;
        break;
      }
      case 'diagnostics.test':
        result = app.diagnostics.sample <= app.diagnostics.threshold ? '测试通过' : '测试超出阈值';
        app.diagnostics.lastTest = result;
        break;
      default:
        throw new Error('未知的业务操作。');
    }
    resource.version++;
    return { result, version: resource.version };
  }, { appId });
}

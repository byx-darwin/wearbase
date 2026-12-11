import type { Directory } from '../data/model';
import { currentDirectory, transaction } from '../data/repository';
import { createBusinessRecord } from './appScopes';
import type { ApplicationDefinition, CapabilityDefinition } from './appScopes';
import { canUseApi } from './authorization';
import { appCatalogId, appCatalogOperations, appCatalogRule } from './seeds';

function catalogView(data: Directory) {
  return { ...data.catalog.appCatalog, revision: data.catalog.revision };
}

export function readApplicationCatalog(actor: string) {
  const operation = appCatalogId(currentDirectory().catalog, appCatalogOperations.read);
  return transaction(operation, actor, (data, can) => {
    if (!can(appCatalogId(data.catalog, appCatalogRule.read))) throw new Error('缺少查看应用能力目录的权限。');
    return catalogView(data);
  });
}

type Mutation = Exclude<keyof typeof appCatalogOperations, 'read'>;

function changeCatalog(actor: string, kind: Mutation, id: string, revision: number, mutate: (data: Directory) => void) {
  const operation = appCatalogId(currentDirectory().catalog, appCatalogOperations[kind]);
  return transaction(operation, actor, (data, can) => {
    const catalog = data.catalog;
    const roleId = data.users.find(user => user.id === actor)?.roleId;
    const role = data.roles.find(item => item.id === roleId);
    if (!can(appCatalogId(catalog, appCatalogRule.read)) || !can(appCatalogId(catalog, appCatalogRule.write)) ||
        !canUseApi(catalog, role, appCatalogId(catalog, appCatalogOperations.read))) {
      throw new Error('缺少维护应用能力目录的权限。');
    }
    if (catalog.revision !== revision) throw new Error('资源目录已更新，请重新读取后核对。');
    mutate(data);
    catalog.revision++;
    return catalogView(data);
  }, id);
}

function saveItem<T extends { id: string; name: string }>(items: T[], draft: T, originalId: string | null) {
  if (!/^[a-z][a-z0-9._-]{0,63}$/.test(draft.id) || Object.hasOwn(Object.prototype, draft.id)) {
    throw new Error('编码须以小写字母开头，可使用小写字母、数字、点、下划线和短横线，最长 64 个字符。');
  }
  if (!draft.name || draft.name.length > 80) throw new Error('名称须为 1 至 80 个字符。');
  const index = items.findIndex(item => item.id === draft.id);
  if (originalId === null) {
    if (index !== -1) throw new Error('编码已存在。');
    items.push(draft);
    return;
  }
  if (originalId !== draft.id || index === -1) throw new Error('记录已删除或编码已变更。');
  items[index] = draft;
}

function cleanupGrants(data: Directory) {
  const apps = new Map(data.catalog.appCatalog.apps.map(app => [app.id, new Set(app.capabilityIds)]));
  for (const role of data.roles) {
    if (!role.appGrants) continue;
    let changed = false;
    for (const [app, grants] of Object.entries(role.appGrants)) {
      const offered = apps.get(app);
      if (!offered) {
        delete role.appGrants[app];
        changed = true;
        continue;
      }
      const remaining = grants.filter(id => offered.has(id));
      if (remaining.length !== grants.length) {
        role.appGrants[app] = remaining;
        changed = true;
      }
    }
    if (changed) role.revision = (role.revision ?? 0) + 1;
  }
}

export function saveApplication(actor: string, fields: ApplicationDefinition, revision: number, originalId: string | null) {
  const draft = { id: fields.id.trim(), name: fields.name.trim(), capabilityIds: fields.capabilityIds };
  return changeCatalog(actor, 'saveApp', draft.id, revision, data => {
    const { capabilities, apps } = data.catalog.appCatalog;
    if (!Array.isArray(draft.capabilityIds) || new Set(draft.capabilityIds).size !== draft.capabilityIds.length ||
        !draft.capabilityIds.every(id => capabilities.some(capability => capability.id === id))) {
      throw new Error('请选择目录中有效的能力项。');
    }
    saveItem(apps, draft, originalId);
    if (originalId === null) data.business[draft.id] = createBusinessRecord(draft.name);
    else cleanupGrants(data);
  });
}

export function deleteApplication(actor: string, id: string, revision: number) {
  return changeCatalog(actor, 'deleteApp', id, revision, data => {
    const catalog = data.catalog.appCatalog;
    if (!catalog.apps.some(app => app.id === id)) throw new Error('应用已删除，请重新读取。');
    catalog.apps = catalog.apps.filter(app => app.id !== id);
    delete data.business[id];
    cleanupGrants(data);
  });
}

export function saveCapability(actor: string, fields: CapabilityDefinition, revision: number, originalId: string | null) {
  const draft = { id: fields.id.trim(), name: fields.name.trim(), group: fields.group.trim() };
  return changeCatalog(actor, 'saveCapability', draft.id, revision, data => {
    if (!draft.group || draft.group.length > 40) throw new Error('所属分组须为 1 至 40 个字符。');
    saveItem(data.catalog.appCatalog.capabilities, draft, originalId);
  });
}

export function deleteCapability(actor: string, id: string, revision: number) {
  return changeCatalog(actor, 'deleteCapability', id, revision, data => {
    const catalog = data.catalog.appCatalog;
    if (!catalog.capabilities.some(capability => capability.id === id)) throw new Error('能力项已删除，请重新读取。');
    catalog.capabilities = catalog.capabilities.filter(capability => capability.id !== id);
    for (const app of catalog.apps) app.capabilityIds = app.capabilityIds.filter(capability => capability !== id);
    cleanupGrants(data);
  });
}

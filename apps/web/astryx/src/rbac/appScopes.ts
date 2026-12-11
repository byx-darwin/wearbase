const seedApps = [
  { id: 'atlas', name: '图集应用' },
  { id: 'spark', name: '灵感应用' },
] as const;

export const builtinCapabilities = [
  { id: 'messages.read', name: '查看消息', group: '消息' },
  { id: 'messages.edit', name: '编辑消息草稿', group: '消息' },
  { id: 'messages.publish', name: '发布消息', group: '消息' },
  { id: 'messages.retry', name: '重试失败消息', group: '消息' },
  { id: 'purchases.read', name: '查看内购', group: '内购' },
  { id: 'purchases.edit', name: '编辑内购草稿', group: '内购' },
  { id: 'purchases.publish', name: '发布内购价格', group: '内购' },
  { id: 'diagnostics.read', name: '查看运维', group: '运维' },
  { id: 'diagnostics.configure', name: '配置运维阈值', group: '运维' },
  { id: 'diagnostics.test', name: '执行运维测试', group: '运维' },
] as const;
export type Capability = typeof builtinCapabilities[number]['id'];

export function applicationScopedApi(api: { id: string; path: string }) {
  return api.path.split('/').some(segment => segment === ':ak' || segment === '{ak}')
    || builtinCapabilities.some(capability => capability.id === api.id);
}

export interface CapabilityDefinition { id: string; name: string; group: string }
export interface ApplicationDefinition { id: string; name: string; capabilityIds: string[] }
export interface ApplicationCatalog { apps: ApplicationDefinition[]; capabilities: CapabilityDefinition[] }

export function createApplicationCatalog(): ApplicationCatalog {
  return {
    apps: seedApps.map(app => ({ ...app, capabilityIds: builtinCapabilities.map(capability => capability.id) })),
    capabilities: builtinCapabilities.map(capability => ({ ...capability })),
  };
}

export function applicationOffers(catalog: ApplicationCatalog, appId: string, capability: string) {
  return catalog.apps.some(app => app.id === appId && app.capabilityIds.includes(capability))
    && catalog.capabilities.some(item => item.id === capability);
}

export function allAppGrants(catalog: ApplicationCatalog): Record<string, string[]> {
  return Object.fromEntries(catalog.apps.map(app => [app.id, [...app.capabilityIds]]));
}

export function validateAppGrants(catalog: ApplicationCatalog, grants: Record<string, string[]>) {
  if (!grants || typeof grants !== 'object' || Array.isArray(grants)) throw new Error('应用授权格式无效。');
  for (const [id, values] of Object.entries(grants)) {
    if (!catalog.apps.some(app => app.id === id) || !Array.isArray(values)
      || !values.every(value => applicationOffers(catalog, id, value)) || new Set(values).size !== values.length) {
      throw new Error('应用或业务能力无效，请重新核对授权。');
    }
  }
}

export interface MessageRecord { version: number; draft: string; published: string; delivered: boolean }
export interface PurchaseRecord { version: number; draftCents: number; publishedCents: number }
export interface DiagnosticsRecord { version: number; threshold: number; sample: number; lastTest: string }
export interface BusinessApp { messages: MessageRecord; purchases: PurchaseRecord; diagnostics: DiagnosticsRecord }
export type BusinessState = Record<string, BusinessApp>;
export function createBusinessRecord(name: string, index = 0): BusinessApp {
  return {
    messages: { version: 1, draft: name + '更新提醒', published: name + '欢迎消息', delivered: false },
    purchases: { version: 1, draftCents: 1200 + index * 600, publishedCents: 1200 + index * 600 },
    diagnostics: { version: 1, threshold: 300, sample: 120 + index * 80, lastTest: '尚未测试' },
  };
}

export function createBusinessState(catalog: ApplicationCatalog, saved: BusinessState = {}): BusinessState {
  return Object.fromEntries(catalog.apps.map((app, index) => [
    app.id, Object.hasOwn(saved, app.id) ? saved[app.id] : createBusinessRecord(app.name, index),
  ]));
}

import { createApplicationCatalog } from './appScopes';
import type { ApiResource, Catalog, Rule } from './catalog';

const sections = [
  { id: 'group.overview', title: '概览' },
  { id: 'group.organization', title: '系统管理' },
  { id: 'group.business', title: '应用管理' },
  { id: 'group.security', title: '安全运营' },
];
type PageDefinition = {
  id: string;
  path: string;
  component: string;
  title: string;
  group: string;
  icon: string;
  grant: string;
  readApi: string;
  accessRule?: string;
};
const enterpriseSetupCode = 'enterprise.setup';
export const enterpriseSetupOperation = (catalog: Catalog) => catalog.enterpriseSetupId ?? enterpriseSetupCode;

export const appCatalogRule = { read: 'app-catalog.read', write: 'app-catalog.manage' } as const;
export const appCatalogOperations = {
  read: 'catalog.apps.read',
  saveApp: 'catalog.apps.save',
  deleteApp: 'catalog.apps.remove',
  saveCapability: 'catalog.capabilities.save',
  deleteCapability: 'catalog.capabilities.remove',
} as const;

export function appCatalogId(catalog: Catalog, id: string) {
  return catalog.appCatalogIds?.[id] ?? id;
}

export const departmentRules = {
  read: 'departments.read',
  create: 'departments.create',
  edit: 'departments.edit',
  delete: 'departments.delete',
} as const;
export const departmentOperations = {
  list: 'departments.list',
  create: 'departments.add',
  update: 'departments.save',
  remove: 'departments.remove',
} as const;

export function departmentResourceId(catalog: Catalog, id: string) {
  return catalog.departmentIds?.[id] ?? id;
}

export const integrationResources = {
  storage: {
    rule: { read: 'storage.read', write: 'storage.configure' },
    api: { read: 'storage.config.read', save: 'storage.config.save' },
  },
  sms: {
    rule: { read: 'sms.read', write: 'sms.configure', test: 'sms.test' },
    api: { read: 'sms.config.read', save: 'sms.config.save', readTest: 'sms.test.preview', writeTest: 'sms.test.send', verify: 'sms.test.verify' },
  },
} as const;

export function integrationResourceId(catalog: Catalog, id: string) {
  return catalog.integrationIds?.[id] ?? id;
}

export const integrationPageAliases: Readonly<Partial<Record<string, string>>> = {
  storageConfig: 'storageBuckets',
  smsConfig: 'smsTemplates',
};

export function integrationActionDirectory(catalog: Catalog, id: string) {
  const scope = Object.values(integrationResources).find(({ rule }) =>
    id === integrationResourceId(catalog, rule.write) || ('test' in rule && id === integrationResourceId(catalog, rule.test)));
  return scope && integrationResourceId(catalog, scope.rule.read);
}

const integrationPages: PageDefinition[] = [
  {
    id: 'storage.buckets.read', path: '/storage-config/buckets', component: 'storageBuckets',
    title: '存储桶', icon: 'Database', grant: '查看存储桶', group: integrationResources.storage.rule.read,
    accessRule: integrationResources.storage.rule.read, readApi: integrationResources.storage.api.read,
  },
  {
    id: 'storage.locations.read', path: '/storage-config/locations', component: 'storageLocations',
    title: '存储位置', icon: 'FolderOpen', grant: '查看存储位置', group: integrationResources.storage.rule.read,
    accessRule: integrationResources.storage.rule.read, readApi: integrationResources.storage.api.read,
  },
  {
    id: 'sms.templates.read', path: '/sms-config/templates', component: 'smsTemplates',
    title: '短信模板', icon: 'MessageSquare', grant: '查看短信模板', group: integrationResources.sms.rule.read,
    accessRule: integrationResources.sms.rule.read, readApi: integrationResources.sms.api.read,
  },
  {
    id: 'sms.scenarios.read', path: '/sms-config/scenarios', component: 'smsScenarios',
    title: '验证码场景', icon: 'KeyRound', grant: '查看验证码场景', group: integrationResources.sms.rule.read,
    accessRule: integrationResources.sms.rule.read, readApi: integrationResources.sms.api.read,
  },
];
const integrationRules = [
  ...Object.values(integrationResources).flatMap(resource => Object.values(resource.rule)),
  ...integrationPages.map(page => page.id),
];
const integrationApis = Object.values(integrationResources).flatMap(resource => Object.values(resource.api));

export const pageDefinitions: PageDefinition[] = [
  {
    id: 'dashboard.read',
    path: '/',
    component: 'dashboard',
    title: '工作台',
    group: 'group.overview',
    icon: 'LayoutGrid',
    grant: '查看工作台',
    readApi: 'dashboard.read',
  },
  {
    id: 'users.read',
    path: '/users',
    component: 'users',
    title: '用户管理',
    group: 'group.organization',
    icon: 'Users',
    grant: '查看用户',
    readApi: 'users.list',
  },
  {
    id: departmentRules.read,
    path: '/departments',
    component: 'departments',
    title: '部门管理',
    group: 'group.organization',
    icon: 'Building2',
    grant: '查看部门',
    readApi: departmentOperations.list,
  },
  {
    id: integrationResources.storage.rule.read,
    path: '/storage-config',
    component: 'storageConfig',
    title: '存储配置',
    group: 'group.organization',
    icon: 'Database',
    grant: '查看存储配置',
    readApi: integrationResources.storage.api.read,
  },
  {
    id: integrationResources.sms.rule.read,
    path: '/sms-config',
    component: 'smsConfig',
    title: '短信配置',
    group: 'group.organization',
    icon: 'MessageSquare',
    grant: '查看短信配置',
    readApi: integrationResources.sms.api.read,
  },
  {
    id: 'roles.read',
    path: '/roles',
    component: 'roles',
    title: '角色权限',
    group: 'group.organization',
    icon: 'ShieldCheck',
    grant: '查看角色',
    readApi: 'roles.list',
  },
  {
    id: 'permissions.read',
    path: '/permissions',
    component: 'permissions',
    title: '权限字典',
    group: 'group.organization',
    icon: 'BookOpen',
    grant: '查看权限字典',
    readApi: 'permissions.list',
  },
  {
    id: 'rules.read',
    path: '/rules',
    component: 'rules',
    title: '菜单规则',
    group: 'group.organization',
    icon: 'ListTree',
    grant: '查看菜单规则',
    readApi: 'catalog.rules.read',
  },
  {
    id: 'apis.read',
    path: '/apis',
    component: 'apis',
    title: 'API 资源',
    group: 'group.organization',
    icon: 'Network',
    grant: '查看 API 资源',
    readApi: 'catalog.apis.read',
  },
  {
    id: 'access.read',
    path: '/access/review',
    component: 'review',
    title: '申请审批',
    group: 'group.organization',
    icon: 'ClipboardCheck',
    grant: '查看开通申请',
    readApi: 'access.list',
  },
  {
    id: 'apps.read',
    path: '/applications',
    component: 'applications',
    title: '应用工作区',
    group: 'group.business',
    icon: 'AppWindow',
    grant: '进入应用工作区',
    readApi: 'apps.open',
  },
  {
    id: 'audit.read',
    path: '/audit',
    component: 'audit',
    title: '审计记录',
    group: 'group.security',
    icon: 'Activity',
    grant: '查询审计记录',
    readApi: 'audit.list',
  },
  {
    id: 'limits.manage',
    path: '/rate-limits',
    component: 'limits',
    title: '限流配置',
    group: 'group.security',
    icon: 'Gauge',
    grant: '管理限流配置',
    readApi: 'limits.read',
  },
  {
    id: appCatalogRule.read,
    path: '/application-capabilities',
    component: 'appCatalog',
    title: '应用能力维护',
    group: 'group.business',
    icon: 'ListTree',
    grant: '查看应用和能力项',
    readApi: appCatalogOperations.read,
  },
  ...integrationPages,
];
export const dictionaryButtons = [
  ['permissions.create', 'permissions.read', '新增权限'],
  ['permissions.edit', 'permissions.read', '编辑权限'],
  ['permissions.delete', 'permissions.read', '删除权限'],
] as const;
const buttons = [
  ['users.write', 'users.read', '新增与编辑用户'],
  ['users.assign', 'users.read', '分配用户角色'],
  ['users.export', 'users.read', '导出用户'],
  ['users.disable', 'users.read', '停用用户'],
  [departmentRules.create, departmentRules.read, '新增部门'],
  [departmentRules.edit, departmentRules.read, '编辑部门'],
  [departmentRules.delete, departmentRules.read, '删除部门'],
  [integrationResources.storage.rule.write, integrationResources.storage.rule.read, '维护存储配置'],
  [integrationResources.sms.rule.write, integrationResources.sms.rule.read, '维护短信配置'],
  [integrationResources.sms.rule.test, integrationResources.sms.rule.read, '短信预览与试发'],
  ['roles.write', 'roles.read', '编辑角色与授权'],
  ['access.review', 'access.read', '审批开通申请'],
  ['rules.manage', 'rules.read', '维护菜单规则'],
  ['apis.manage', 'apis.read', '维护 API 资源'],
  [appCatalogRule.write, appCatalogRule.read, '维护应用和能力项'],
  ...dictionaryButtons,
];
export function rulePermissionTitle(rule: Rule) {
  const page = pageDefinitions.find(item => item.id === rule.id && item.title === rule.title);
  return rule.permissionTitle ?? page?.grant ?? rule.title;
}

// Stable operation IDs connect the local repository to the HTTP permissions
// used by a project adapter. The last column is only for migrating old roles.
const endpoints: [string, string, string, string, string, string][] = [
  ['dashboard.read', '工作台', '查看工作台', 'GET', '/dashboard', 'dashboard.read'],
  ['users.list', '用户', '读取用户列表', 'GET', '/users', 'users.read'],
  ['users.export', '用户', '导出用户', 'GET', '/users/export', 'users.export'],
  ['users.save', '用户', '编辑成员资料或状态', 'PUT', '/users/:id', 'users.write|users.disable'],
  ['users.assign', '用户', '分配用户角色', 'PUT', '/users/:id/role', 'users.assign'],
  [departmentOperations.list, '部门', '读取部门列表', 'GET', '/departments', ''],
  [departmentOperations.create, '部门', '新增部门', 'POST', '/departments', ''],
  [departmentOperations.update, '部门', '编辑部门', 'PUT', '/departments', ''],
  [departmentOperations.remove, '部门', '删除部门', 'DELETE', '/departments', ''],
  [integrationResources.storage.api.read, '对象存储', '读取存储配置', 'GET', '/storage/config', ''],
  [integrationResources.storage.api.save, '对象存储', '保存存储配置', 'PUT', '/storage/config', ''],
  [integrationResources.sms.api.read, '短信', '读取短信配置', 'GET', '/sms/config', ''],
  [integrationResources.sms.api.save, '短信', '保存短信配置', 'PUT', '/sms/config', ''],
  [integrationResources.sms.api.readTest, '短信', '预览短信', 'POST', '/sms/preview', ''],
  [integrationResources.sms.api.writeTest, '短信', '模拟试发短信', 'POST', '/sms/test', ''],
  [integrationResources.sms.api.verify, '短信', '验证手机验证码', 'POST', '/sms/verify', ''],
  ['roles.list', '角色', '读取角色列表', 'GET', '/roles', 'roles.read'],
  ['roles.add', '角色', '新建角色', 'POST', '/roles', 'roles.write'],
  ['roles.update', '角色', '修改角色资料和状态', 'PUT', '/roles/:id', ''],
  ['roles.delete', '角色', '删除角色', 'DELETE', '/roles/:id', ''],
  ['roles.permissions', '角色', '修改角色权限', 'PUT', '/roles/:id/grants', 'roles.write'],
  ['permissions.list', '规则', '查询权限字典', 'GET', '/permissions', 'permissions.read'],
  ['catalog.rules.read', '规则', '读取菜单规则', 'GET', '/rules', 'rules.read'],
  ['catalog.rules.save', '规则', '保存菜单规则', 'PUT', '/rules/:id', 'rules.manage'],
  ['catalog.rules.remove', '规则', '删除菜单规则', 'DELETE', '/rules/:id', 'rules.manage'],
  ['catalog.apis.read', '接口', '读取 API 资源', 'GET', '/apis', 'apis.read'],
  ['catalog.apis.save', '接口', '保存 API 资源', 'PUT', '/apis/:id', 'apis.manage'],
  ['catalog.apis.remove', '接口', '删除 API 资源', 'DELETE', '/apis/:id', 'apis.manage'],
  ['access.list', '员工开通', '读取申请列表', 'GET', '/applications/access', ''],
  ['access.lookup', '员工开通', '查询申请详情', 'GET', '/applications/access/:id', 'access.read'],
  ['access.review', '员工开通', '审批开通申请', 'PUT', '/applications/access/:id', 'access.review'],
  ['auth.totp', '登录验证', '验证登录设备', 'POST', '/auth/totp', ''],
  ['audit.list', '安全运营', '查询审计记录', 'GET', '/audit', 'audit.read'],
  ['limits.read', '安全运营', '读取限流规则', 'GET', '/limits', 'limits.manage'],
  ['limits.set', '安全运营', '设置限流规则', 'PUT', '/limits/:id', 'limits.manage'],
  ['apps.open', '应用', '进入应用工作区', 'GET', '/apps', 'apps.read'],
  ['messages.read', '应用消息', '读取消息', 'GET', '/apps/:ak/messages', ''],
  ['messages.edit', '应用消息', '编辑消息', 'PUT', '/apps/:ak/messages/:id', ''],
  ['messages.publish', '应用消息', '发布消息', 'POST', '/apps/:ak/messages/:id/publish', ''],
  ['messages.retry', '应用消息', '重试消息推送', 'POST', '/apps/:ak/messages/:id/retry', ''],
  ['purchases.read', '应用内购', '读取内购配置', 'GET', '/apps/:ak/purchases', ''],
  ['purchases.edit', '应用内购', '编辑内购配置', 'PUT', '/apps/:ak/purchases', ''],
  ['purchases.publish', '应用内购', '发布内购配置', 'POST', '/apps/:ak/purchases/publish', ''],
  ['diagnostics.read', '应用运维', '查看运行状态', 'GET', '/apps/:ak/diagnostics', ''],
  ['diagnostics.configure', '应用运维', '保存运维配置', 'PUT', '/apps/:ak/diagnostics', ''],
  ['diagnostics.test', '应用运维', '执行运维测试', 'POST', '/apps/:ak/diagnostics/test', ''],
  [appCatalogOperations.read, '应用能力', '读取应用和能力项', 'GET', '/app-catalog', ''],
  [appCatalogOperations.saveApp, '应用能力', '保存应用', 'PUT', '/app-catalog/apps', ''],
  [appCatalogOperations.deleteApp, '应用能力', '删除应用', 'DELETE', '/app-catalog/apps', ''],
  [appCatalogOperations.saveCapability, '应用能力', '保存能力项', 'PUT', '/app-catalog/capabilities', ''],
  [appCatalogOperations.deleteCapability, '应用能力', '删除能力项', 'DELETE', '/app-catalog/capabilities', ''],
  [enterpriseSetupCode, '企业登录', '初始化企业登录', 'POST', '/enterprise/setup', ''],
];
export function legacyApiIds(permissions: string[]) {
  return endpoints
    .filter((row) => row[5].split('|').some((key) => permissions.includes(key)))
    .map((row) => row[0]);
}
export function createSeedCatalog(): Catalog {
  const base = { enabled: true, hidden: false, isDefault: false };
  const rules: Rule[] = sections.map((group, i) => ({
    ...base,
    id: group.id,
    title: group.title,
    type: 'directory',
    parentId: null,
    order: (i + 1) * 10,
  }));
  for (const [i, page] of pageDefinitions.entries()) {
    if (page.accessRule) continue;
    rules.push({
      ...base,
      id: page.id,
      type: 'menu',
      title: page.title,
      parentId: page.group,
      order: (i + 1) * 10,
      icon: page.icon,
      path: page.path,
      component: page.component,
    });
  }
  for (const [i, [id, parentId, title]] of buttons.entries())
    rules.push({ ...base, id, parentId, title, type: 'button', order: (i + 1) * 10 });
  const apis: ApiResource[] = endpoints.map(([id, group, description, method, path]) => ({
    id,
    group,
    description,
    method,
    path: '/api' + path,
    enabled: true,
    isDefault: false,
  }));
  const catalog: Catalog = {
    rules, apis, appCatalog: createApplicationCatalog(), enterpriseSetupId: enterpriseSetupCode,
    departmentIds: {}, integrationIds: {}, revision: 1, schemaVersion: 11,
  };
  installIntegrationPages(catalog, []);
  return catalog;
}
const seed = createSeedCatalog();
const seedRules = new Map(seed.rules.map(rule => [rule.id, rule]));
const seedApis = new Map(seed.apis.map(api => [api.id, api]));

function installCatalogSection(catalog: Catalog, reservedIds: string[], menuCode: string, buttonCodes: string[], apiCodes: string[]) {
  const takenRules = new Set([...catalog.rules.map(rule => rule.id), ...reservedIds]);
  const takenApis = new Set([...catalog.apis.map(api => api.id), ...reservedIds]);
  const aliases: Record<string, string> = {};
  function nextId(id: string, reserved: Set<string>) {
    let available = id;
    while (reserved.has(available)) available = 'template.' + available;
    reserved.add(available);
    if (id !== available) aliases[id] = available;
    return available;
  }
  const menu = seedRules.get(menuCode)!;
  let path = menu.path!;
  while (catalog.rules.some(rule => rule.path?.toLowerCase() === path)) path += '-template';
  const menuId = nextId(menu.id, takenRules);
  catalog.rules.push({ ...menu, id: menuId, path });
  for (const code of buttonCodes) {
    const button = seedRules.get(code)!;
    catalog.rules.push({ ...button, id: nextId(code, takenRules), parentId: menuId });
  }
  for (const original of apiCodes) {
    const api = seedApis.get(original)!;
    let path = api.path;
    while (catalog.apis.some(item => item.method === api.method && item.path === path)) path += '-template';
    catalog.apis.push({ ...api, id: nextId(original, takenApis), path });
  }
  return aliases;
}

export function installApplicationCatalog(catalog: Catalog, reservedIds: string[]) {
  catalog.appCatalogIds = installCatalogSection(catalog, reservedIds, appCatalogRule.read, [appCatalogRule.write], Object.values(appCatalogOperations));
  catalog.appCatalog = createApplicationCatalog();
}

export function installDepartmentCatalog(catalog: Catalog, reservedIds: string[]) {
  catalog.departmentIds = installCatalogSection(catalog, reservedIds, departmentRules.read,
    [departmentRules.create, departmentRules.edit, departmentRules.delete], Object.values(departmentOperations));
}

export function installIntegrationCatalog(catalog: Catalog, reservedIds: string[]) {
  catalog.integrationIds = {};
  for (const { rule, api } of Object.values(integrationResources)) {
    Object.assign(catalog.integrationIds, installCatalogSection(catalog, reservedIds,
      rule.read, Object.values(rule).filter(id => id !== rule.read), Object.values(api)));
  }
}

export function installSmsVerificationApi(catalog: Catalog, reservedIds: string[]) {
  const reserved = new Set([...catalog.apis.map(api => api.id), ...reservedIds]);
  const original = integrationResources.sms.api.verify;
  const api = seedApis.get(original)!;
  let id: string = original;
  while (reserved.has(id)) id = 'template.' + id;
  let path = api.path;
  while (catalog.apis.some(item => item.method === api.method && item.path === path)) path += '-template';
  catalog.apis.push({ ...api, id, path });
  if (id !== original) (catalog.integrationIds ??= {})[original] = id;
}

export function installIntegrationPages(catalog: Catalog, roles: { permissions: string[]; revision?: number }[]) {
  const reserved = new Set([...catalog.rules.map(rule => rule.id), ...roles.flatMap(role => role.permissions)]);
  for (const { rule } of Object.values(integrationResources)) {
    const parent = catalog.rules.find(item => item.id === integrationResourceId(catalog, rule.read));
    const basePath = parent?.path;
    if (!parent || !basePath) continue;
    const children = integrationPages.filter(page => page.accessRule === rule.read).map((page, index) => {
      const existing = catalog.rules.find(item => item.id === integrationResourceId(catalog, page.id)
        && item.component === page.component && item.parentId === parent.id);
      if (existing) return existing;
      let id = page.id;
      while (reserved.has(id)) id = 'template.' + id;
      reserved.add(id);
      if (id !== page.id) (catalog.integrationIds ??= {})[page.id] = id;
      let path = basePath + page.path.slice(page.path.lastIndexOf('/'));
      while (catalog.rules.some(item => item.path?.toLowerCase() === path.toLowerCase())) path += '-template';
      const child: Rule = {
        id, path, type: 'menu', parentId: parent.id, component: page.component, title: page.title, icon: page.icon,
        order: (index + 1) * 10, enabled: true, hidden: false, isDefault: parent.isDefault,
      };
      catalog.rules.push(child);
      return child;
    });
    const [first] = children;
    parent.type = 'directory';
    delete parent.component;
    parent.redirect = first.path;
    for (const item of catalog.rules) {
      if (item !== parent && item.redirect === parent.path) item.redirect = first.path;
      if (item.type === 'button' && item.parentId === parent.id && !integrationActionDirectory(catalog, item.id)) item.parentId = first.id;
    }
    for (const role of roles) {
      if (!role.permissions.includes(parent.id)) continue;
      const additions = children.map(item => item.id).filter(id => !role.permissions.includes(id));
      if (!additions.length) continue;
      role.permissions.push(...additions);
      role.revision = (role.revision ?? 0) + 1;
    }
  }
}

export function installEnterpriseSetup(catalog: Catalog, reservedIds: string[]) {
  const api = seedApis.get(enterpriseSetupCode)!;
  const reserved = new Set([...catalog.apis.map(item => item.id), ...reservedIds]);
  let id = api.id;
  while (reserved.has(id)) id = 'template.' + id;
  let path = api.path;
  while (catalog.apis.some(item => item.method === api.method && item.path === path)) path += '-template';
  catalog.apis.push({ ...api, id, path });
  catalog.enterpriseSetupId = id;
}

export function dictionaryRuleId(catalog: Catalog, action: 'create' | 'edit' | 'delete') {
  const id = 'permissions.' + action;
  return catalog.dictionaryIds?.[id] ?? id;
}

export function builtinRule(catalog: Catalog, id: string) {
  for (const [original, assigned] of Object.entries(catalog.dictionaryIds ?? {})) {
    if (id === assigned) return seedRules.get(original);
    if (id === original) return undefined;
  }
  const departmentRule = Object.values(departmentRules).find(code => departmentResourceId(catalog, code) === id);
  if (departmentRule) return catalog.rules.find(rule => rule.id === id) ?? seedRules.get(departmentRule);
  if (Object.values(departmentRules).some(code => code === id)) return undefined;
  const integrationRule = integrationRules.find(code => integrationResourceId(catalog, code) === id);
  if (integrationRule) return catalog.rules.find(rule => rule.id === id) ?? seedRules.get(integrationRule);
  if (integrationRules.some(code => code === id)) return undefined;
  const original = Object.values(appCatalogRule).find(code => appCatalogId(catalog, code) === id);
  if (original) return catalog.rules.find(rule => rule.id === id) ?? seedRules.get(original);
  if (Object.values(appCatalogRule).some(code => code === id)) return undefined;
  return seedRules.get(id);
}

export function builtinApi(catalog: Catalog, id: string) {
  if (id === enterpriseSetupOperation(catalog)) return catalog.apis.find(api => api.id === id) ?? seedApis.get(enterpriseSetupCode);
  if (id === enterpriseSetupCode) return undefined;
  const departmentApi = Object.values(departmentOperations).find(code => departmentResourceId(catalog, code) === id);
  if (departmentApi) return catalog.apis.find(api => api.id === id) ?? seedApis.get(departmentApi);
  if (Object.values(departmentOperations).some(code => code === id)) return undefined;
  const integrationApi = integrationApis.find(code => integrationResourceId(catalog, code) === id);
  if (integrationApi) return catalog.apis.find(api => api.id === id) ?? seedApis.get(integrationApi);
  if (integrationApis.some(code => code === id)) return undefined;
  const original = Object.values(appCatalogOperations).find(code => appCatalogId(catalog, code) === id);
  if (original) return catalog.apis.find(api => api.id === id) ?? seedApis.get(original);
  if (Object.values(appCatalogOperations).some(code => code === id)) return undefined;
  return seedApis.get(id);
}

export const baseEndpoints = endpoints.map(([code, , label]) => ({ code, label }));

export const retiredPolicyApis = new Map([
  ['security.verify', '签发逐笔验证票据'],
  ['security.policy.read', '读取二次验证策略'],
  ['security.policy', '保存二次验证策略'],
]);

export const retiredStorageTestApis = new Map([
  ['storage.test.read', { method: 'GET', label: '读回测试对象' }],
  ['storage.test.write', { method: 'POST', label: '写入测试对象' }],
  ['storage.test.remove', { method: 'DELETE', label: '删除测试对象' }],
]);

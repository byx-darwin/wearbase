import type { Role } from '../data/model';
import type { Catalog, Rule } from './catalog';
import { appCatalogId, departmentResourceId, integrationPageAliases, integrationResourceId, pageDefinitions, legacyApiIds } from './seeds';

export function systemAdmin(role: Role) {
  return role.system === true && role.id === 'admin';
}

export function canUseRule(catalog: Catalog, role: Role | undefined, id: string) {
  if (!role || role.enabled === false || (!systemAdmin(role) && !role.permissions.includes(id))) return false;
  const visited = new Set<string>();
  let current: string | null = id;
  while (current !== null) {
    if (visited.has(current)) return false;
    visited.add(current);
    const node: Rule | undefined = catalog.rules.find((item) => item.id === current);
    if (!node?.enabled) return false;
    current = node.parentId;
  }
  return true;
}

export function canUseApi(catalog: Catalog, role: Role | undefined, id: string) {
  return (
    !!role &&
    role.enabled !== false &&
    catalog.apis.some((api) => api.id === id && api.enabled) &&
    (systemAdmin(role) || !!role.apiIds?.includes(id))
  );
}

// A historical role inherits only the API operations that its old grants
// already allowed. A saved empty grant list is an explicit revocation.
export function migrateRole(role: Role, catalog: Catalog, legacy: boolean): Role {
  const permissions = new Set(role.permissions);
  if (legacy && permissions.has('access.review')) permissions.add('access.read');
  const map = new Map(catalog.rules.map((rule) => [rule.id, rule]));
  if (legacy)
    for (const permission of permissions) {
      const parent = map.get(permission)?.parentId;
      if (parent && map.get(parent)?.type === 'directory') permissions.add(parent);
    }
  const initialized = { code: role.id, order: 0, enabled: true, revision: 0, ...role };
  if (systemAdmin(role))
    return {
      ...initialized,
      permissions: catalog.rules.map((item) => item.id),
      apiIds: catalog.apis.map((item) => item.id),
    };
  return { ...initialized, permissions: [...permissions], apiIds: role.apiIds ?? legacyApiIds([...permissions]) };
}

export function pageDefinition(rule: Rule, catalog?: Catalog) {
  const component = rule.component ? integrationPageAliases[rule.component] ?? rule.component : undefined;
  const page = rule.type === 'menu' ? pageDefinitions.find(item => item.component === component) : undefined;
  if (!catalog || !page) return page;
  if (page.accessRule) return {
    ...page, id: integrationResourceId(catalog, page.id), readApi: integrationResourceId(catalog, page.readApi),
    accessRule: integrationResourceId(catalog, page.accessRule),
  };
  const resourceId = page.component === 'appCatalog' ? appCatalogId
    : page.component === 'departments' ? departmentResourceId : undefined;
  return resourceId ? { ...page, id: resourceId(catalog, page.id), readApi: resourceId(catalog, page.readApi) } : page;
}

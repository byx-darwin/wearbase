import { lazy } from 'react';
import type { ComponentType } from 'react';
import {
  Activity,
  AppWindow,
  BookOpen,
  Building2,
  ClipboardCheck,
  Database,
  FolderOpen,
  Gauge,
  KeyRound,
  LayoutGrid,
  ListTree,
  MessageSquare,
  Network,
  ShieldCheck,
  Users,
} from 'lucide-react';
import type { Catalog, Rule } from './rbac/catalog';
import { pageDefinition } from './rbac/authorization';
import { integrationResourceId, integrationResources } from './rbac/seeds';
import { Dashboard } from './pages/Dashboard';
import { UsersPage } from './pages/Users';
import { RolesPage } from './pages/Roles';
import { PermissionsPage } from './pages/Permissions';

const StorageBuckets = lazy(() => import('./integrations/StorageConfigPage').then(m => ({ default: m.StorageBucketsPage })));
const SmsTemplates = lazy(() => import('./integrations/SmsConfigPage').then(m => ({ default: m.SmsTemplatesPage })));

export const pages: Record<string, ComponentType> = {
  dashboard: Dashboard,
  users: UsersPage,
  storageBuckets: StorageBuckets,
  storageLocations: lazy(() => import('./integrations/StorageConfigPage').then(m => ({ default: m.StorageLocationsPage }))),
  smsTemplates: SmsTemplates,
  smsScenarios: lazy(() => import('./integrations/SmsConfigPage').then(m => ({ default: m.SmsScenariosPage }))),
  departments: lazy(() => import('./departments/DepartmentsPage').then(m => ({ default: m.DepartmentsPage }))),
  roles: RolesPage,
  permissions: PermissionsPage,
  review: lazy(() => import('./access/ReviewPage').then((m) => ({ default: m.ReviewPage }))),
  audit: lazy(() => import('./operations/pages').then((m) => ({ default: m.AuditPage }))),
  limits: lazy(() => import('./operations/pages').then((m) => ({ default: m.LimitsPage }))),
  rules: lazy(() => import('./rbac/CatalogPages').then((m) => ({ default: m.RulePage }))),
  apis: lazy(() => import('./rbac/CatalogPages').then((m) => ({ default: m.ApiPage }))),
  appCatalog: lazy(() => import('./rbac/AppCatalogPage').then(m => ({ default: m.AppCatalogPage }))),
  applications: lazy(() => import('./rbac/AppWorkspace').then((m) => ({ default: m.AppWorkspace }))),
};
const icons = {
  Activity,
  AppWindow,
  BookOpen,
  Building2,
  ClipboardCheck,
  Database,
  FolderOpen,
  Gauge,
  KeyRound,
  LayoutGrid,
  ListTree,
  MessageSquare,
  Network,
  ShieldCheck,
  Users,
};
export const navIcon = (name?: string) => icons[name as keyof typeof icons] ?? LayoutGrid;
type Check = (id: string) => boolean;
export const ruleOrder = (a: Rule, b: Rule) => a.order - b.order || a.title.localeCompare(b.title, 'zh-CN');
export function hasPageGrant(rule: Rule, can: Check, catalog: Catalog) {
  const definition = pageDefinition(rule, catalog);
  return !!definition && can(rule.id) && can(definition.id) && (!definition.accessRule || can(definition.accessRule));
}
export function canReadPage(component: string, readApi: string, canApi: Check) {
  return canApi(readApi) || (component === 'review' && canApi('access.lookup'));
}
export function integrationTabScope(rule: Rule, catalog: Catalog) {
  const definition = pageDefinition(rule, catalog);
  return definition?.id === rule.id ? definition.accessRule : undefined;
}

export function integrationTabs(catalog: Catalog, section: keyof typeof integrationResources, can: Check, canApi: Check) {
  const scope = integrationResourceId(catalog, integrationResources[section].rule.read);
  return catalog.rules
    .filter(rule => {
      if (!rule.path || rule.hidden) return false;
      const definition = pageDefinition(rule, catalog);
      return definition?.id === rule.id && definition.accessRule === scope
        && hasPageGrant(rule, can, catalog) && canReadPage(definition.component, definition.readApi, canApi);
    })
    .sort(ruleOrder);
}

export interface NavItem {
  rule: Rule;
  children: NavItem[];
  directoryLink?: string;
  integrationDirectory?: boolean;
}
export function directoryDestination(catalog: Catalog, directory: Rule, can: Check) {
  if (!can(directory.id)) return undefined;
  const available = (rule: Rule) => rule.type === 'menu' && !!rule.path && hasPageGrant(rule, can, catalog);
  const preferred = catalog.rules.find(rule => rule.path === directory.redirect && available(rule));
  return preferred ?? catalog.rules
    .filter(rule => rule.parentId === directory.id && pageDefinition(rule, catalog)?.accessRule === directory.id && available(rule))
    .sort(ruleOrder)[0];
}

export function menuTree(catalog: Catalog, can: Check, { includeIntegrationTabs = true } = {}) {
  const integrationDirectories = new Set(Object.values(integrationResources).map(({ rule }) => integrationResourceId(catalog, rule.read)));
  function collect(parent: string | null, visited: ReadonlySet<string>): NavItem[] {
    return catalog.rules
      .filter(
        (rule) =>
          rule.parentId === parent &&
          rule.enabled &&
          !rule.hidden &&
          rule.type !== 'button' &&
          !visited.has(rule.id),
      )
      .sort(ruleOrder)
      .flatMap((rule) => {
        const children = collect(rule.id, new Set([...visited, rule.id]));
        if (rule.type === 'menu' && !hasPageGrant(rule, can, catalog)) return children;
        if (!includeIntegrationTabs && integrationTabScope(rule, catalog)) return children;
        const integrationDirectory = rule.type === 'directory' && integrationDirectories.has(rule.id);
        const destination = rule.type === 'directory' ? directoryDestination(catalog, rule, can) : undefined;
        const directoryLink = destination ? rule.path ?? (integrationDirectory ? destination.path : undefined) : undefined;
        if (rule.type === 'directory' && !children.length && !directoryLink) return [];
        return [{ rule, children, directoryLink, integrationDirectory }];
      });
  }
  return collect(null, new Set());
}
export function firstPage(catalog: Catalog, can: Check, canApi: Check) {
  function walk(nodes: NavItem[]): string | undefined {
    for (const { rule, children } of nodes) {
      const definition = pageDefinition(rule, catalog);
      if (rule.path && definition && canReadPage(definition.component, definition.readApi, canApi))
        return rule.path;
      const child = walk(children);
      if (child) return child;
    }
  }
  return (
    walk(menuTree(catalog, can)) ??
    catalog.rules.find((rule) => {
      const definition = pageDefinition(rule, catalog);
      return (
        definition && hasPageGrant(rule, can, catalog) && canReadPage(definition.component, definition.readApi, canApi)
      );
    })?.path
  );
}

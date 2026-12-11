import type { ApplicationCatalog } from './appScopes';

export type RuleType = 'directory' | 'menu' | 'button';

export interface Rule {
  id: string;
  type: RuleType;
  parentId: string | null;
  title: string;
  permissionTitle?: string;
  description?: string;
  order: number;
  enabled: boolean;
  hidden: boolean;
  isDefault: boolean;
  path?: string;
  component?: string;
  icon?: string;
  redirect?: string;
  locale?: string;
}

export interface ApiResource {
  id: string;
  group: string;
  description: string;
  method: string;
  path: string;
  enabled: boolean;
  isDefault: boolean;
}

export interface Catalog {
  rules: Rule[];
  apis: ApiResource[];
  appCatalog: ApplicationCatalog;
  revision: number;
  schemaVersion?: number;
  dictionaryIds?: Record<string, string>;
  appCatalogIds?: Record<string, string>;
  departmentIds?: Record<string, string>;
  integrationIds?: Record<string, string>;
  enterpriseSetupId?: string;
}
export const ruleTypeNames = { directory: '目录', menu: '菜单', button: '按钮' };
export const httpMethods = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'] as const;

export function ruleTree(rules: Rule[]) {
  const children = new Map<string | null, Rule[]>();
  for (const rule of rules) {
    const siblings = children.get(rule.parentId) ?? [];
    siblings.push(rule);
    children.set(rule.parentId, siblings);
  }
  const rows: { rule: Rule; depth: number }[] = [];
  function visit(parentId: string | null, depth: number) {
    const siblings = children.get(parentId) ?? [];
    siblings.sort((left, right) => left.order - right.order || left.id.localeCompare(right.id));
    for (const rule of siblings) {
      rows.push({ rule, depth });
      visit(rule.id, depth + 1);
    }
  }
  visit(null, 0);
  return rows;
}

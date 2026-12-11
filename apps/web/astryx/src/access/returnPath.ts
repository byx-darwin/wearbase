import type { Catalog } from '../rbac/catalog';

export function personalProfilePath(catalog: Catalog) {
  let path = '/account/profile';
  while (catalog.rules.some(rule => rule.path?.toLowerCase() === path)) path += '-self';
  return path;
}

export function deviceReplacementReturnPath(catalog: Catalog) {
  return personalProfilePath(catalog) + '?replace-device=1';
}

export function workspaceReturnPath(value: unknown, catalog: Catalog): string | undefined {
  if (typeof value !== 'string' || !/^\/(?!\/)/.test(value) || /[\\\u0000-\u001f]/.test(value)) return;
  const pathname = value.split(/[?#]/, 1)[0];
  if (pathname === personalProfilePath(catalog)) return value;
  return catalog.rules.some(item => item.type !== 'button' && item.path === pathname) ? value : undefined;
}

import { useState } from 'react';
import { ChevronDown, ChevronRight } from 'lucide-react';
import type { Catalog } from './catalog';
import { ruleTree, ruleTypeNames } from './catalog';
import { rulePermissionTitle } from './seeds';

export type GrantTab = 'rules' | 'apis' | 'apps';
export interface GrantNode {
  key: string;
  id?: string;
  label: string;
  detail?: string;
  disabled?: boolean;
  directory?: boolean;
  contextOnly?: boolean;
  children: GrantNode[];
}

function groups<T>(items: readonly T[], group: (item: T) => string, make: (item: T) => GrantNode): GrantNode[] {
  const children = new Map<string, GrantNode[]>();
  for (const item of items) {
    const key = group(item);
    if (!children.has(key)) children.set(key, []);
    children.get(key)!.push(make(item));
  }
  return [...children].map(([key, list]) => ({ key: 'group:' + key, label: key, children: list }));
}

export function grantTrees(catalog: Catalog): Record<GrantTab, GrantNode[]> {
  const roots: GrantNode[] = [];
  const entries = new Map<string, GrantNode>();
  for (const { rule } of ruleTree(catalog.rules)) {
    const parent = rule.parentId && entries.get(rule.parentId);
    const node: GrantNode = { key: rule.id, id: rule.id, label: rulePermissionTitle(rule),
      directory: rule.type === 'directory', detail: [ruleTypeNames[rule.type], rule.title, rule.id].join(' · '), disabled: !rule.enabled || !!(parent && parent.disabled), children: [] };
    entries.set(rule.id, node);
    (parent ? parent.children : roots).push(node);
  }
  return {
    rules: roots,
    apis: groups(catalog.apis, api => api.group, api => ({ key: 'api:' + api.id, id: api.id,
      label: api.description, detail: [api.method, api.path, api.id].join(' · '), disabled: !api.enabled, children: [] })),
    apps: catalog.appCatalog.apps.map(app => ({ key: app.id, id: app.id, label: '进入应用 ' + app.name + ' · ' + app.id,
      children: groups(catalog.appCatalog.capabilities.filter(cap => app.capabilityIds.includes(cap.id)), cap => cap.group, cap => ({ key: app.id + '/' + cap.id, id: app.id + '/' + cap.id,
        label: cap.name, detail: app.id + ' · ' + cap.id, children: [] })).map(group => ({ ...group, key: app.id + '/' + group.key })) })),
  };
}

export function allNodes(rows: GrantNode[]): GrantNode[] {
  return rows.flatMap(row => [row, ...allNodes(row.children)]);
}

function matching(nodes: GrantNode[], query: string): GrantNode[] {
  if (!query) return nodes;
  return nodes.flatMap(node => {
    if ((node.label + ' ' + (node.detail ?? '')).toLowerCase().includes(query)) return [node];
    const children = matching(node.children, query);
    return children.length ? [{ ...node, children, contextOnly: true }] : [];
  });
}

export function RoleGrantTree({ panelId, labelledBy, tab, tree, selected, editable, onChange }: {
  panelId: string; labelledBy: string; tab: GrantTab; tree: GrantNode[]; selected: string[]; editable: boolean;
  onChange: (ids: string[], explicitlyAdded: string[]) => void;
}) {
  const [search, setSearch] = useState('');
  const [collapsed, setCollapsed] = useState<string[]>([]);
  const query = search.trim().toLowerCase();
  const visible = matching(tree, query);
  const all = allNodes(visible);
  const eligible = all.filter(node => !node.contextOnly && node.id && (!node.disabled || selected.includes(node.id)));
  function toggle(ids: string[], add: boolean) {
    const next = new Set(selected);
    const before = next.size;
    for (const id of ids) add ? next.add(id) : next.delete(id);
    if (next.size !== before) onChange([...next], add ? ids : []);
  }
  function list(nodes: GrantNode[]) {
    return <ul className="role-grant-tree">{nodes.map(node => {
      const branch = node.children.length > 0;
      const open = query.length > 0 || !collapsed.includes(node.key);
      const descendants = allNodes(node.children);
      const items = descendants.filter(item => !item.contextOnly && item.id && (!item.disabled || selected.includes(item.id))).map(item => item.id!);
      const checked = node.id ? selected.includes(node.id) : items.length > 0 && items.every(id => selected.includes(id));
      const mixed = !node.id && !checked && items.some(id => selected.includes(id));
      const label = node.id ? node.label + (tab === 'apis' || (tab === 'apps' && !branch) ? ' · ' + node.id : '') : '全选' + node.label + '权限';
      return <li key={node.key}><div className="role-grant-row">
        {branch ? <button type="button" className="role-expander" aria-label={(open ? '折叠' : '展开') + node.label}
          disabled={!!query} aria-expanded={open} onClick={() => setCollapsed(old => open ? [...old, node.key] : old.filter(key => key !== node.key))}>
          {open ? <ChevronDown size={15} /> : <ChevronRight size={15} />}</button> : <span className="role-expander" />}
        <label><input type="checkbox" aria-label={label} checked={checked}
          ref={input => { if (input) input.indeterminate = mixed; }}
          disabled={!editable || node.contextOnly || (node.disabled && !checked) || (!node.id && !items.length)}
          onChange={event => {
            if (!node.id) toggle(items, event.target.checked);
            else if (event.target.checked) {
              const enabledChildren = node.directory ? descendants.filter(item => item.id && !item.disabled).map(item => item.id!) : [];
              toggle([node.id, ...enabledChildren], true);
            }
            else toggle([node.id, ...items], false);
          }} />
          <span>{node.label}{node.disabled ? '（停用）' : ''}</span>
          {node.detail && <small>{node.detail}</small>}</label>
      </div>{branch && open && list(node.children)}</li>;
    })}</ul>;
  }
  return <div className="role-tree-panel" role="tabpanel" id={panelId} aria-labelledby={labelledBy}>
    <div className="role-tree-tools">
      <input type="search" className="role-search" aria-label="搜索授权项" placeholder="按名称、编码或路径搜索" value={search} onChange={e => setSearch(e.target.value)} />
      <button type="button" onClick={() => setCollapsed([])}>全部展开</button>
      <button type="button" disabled={!!query} onClick={() => setCollapsed(allNodes(tree).map(node => node.key))}>全部收起</button>
      <button type="button" disabled={!editable || !eligible.length} onClick={() => toggle(eligible.filter(n => !n.disabled).map(n => n.id!), true)}>全选{query ? '结果' : '本页签'}</button>
      <button type="button" disabled={!editable || !eligible.length} onClick={() => toggle(eligible.map(n => n.id!), false)}>清除{query ? '结果' : '本页签'}</button>
    </div>
    {visible.length ? list(visible) : <p className="quiet">没有匹配的授权项。</p>}
  </div>;
}

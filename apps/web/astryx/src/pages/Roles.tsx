import { TextInput } from '@astryxdesign/core/TextInput';
import { ChevronRight, ShieldCheck } from 'lucide-react';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { Action, Drawer, IconAction, PanelActions } from '../components/ui';
import { RetryNotice } from '../components/RetryNotice';
import type { Role } from '../data/model';
import { useDirectory } from '../data/store';
import { useWorkspaceDrafts } from '../data/workspaceDrafts';
import type { GrantDraft, GrantSelections } from '../data/workspaceDrafts';
import { useInitialRead, useOperation } from '../operations/request';
import { systemAdmin } from '../rbac/authorization';
import { appCatalogId, appCatalogOperations, appCatalogRule } from '../rbac/seeds';
import type { ApplicationDefinition } from '../rbac/appScopes';
import { allNodes, grantTrees, RoleGrantTree } from '../rbac/RoleGrantTree';
import type { GrantTab } from '../rbac/RoleGrantTree';
import { withAncestors } from '../rbac/roles';
import { mockRequest } from '../mock/client';
import type { AppGrants } from '../rbac/roles';
import '../rbac/roles.css';

export function RolesPage() {
  const { canApi } = useDirectory();
  if (!canApi('roles.list')) return <section className="panel empty"><h2>无权访问</h2><p>当前角色缺少读取角色列表的接口权限。</p></section>;
  return <RoleDirectory />;
}

function RoleDirectory() {
  const { account, roles, memberCounts, can, canApi } = useDirectory();
  const { roleDrafts: drafts, setRoleDrafts: setDrafts, selectedRole, selectRole } = useWorkspaceDrafts();
  const request = useOperation();
  const [loaded, setLoaded] = useState(false);
  const [search, setSearch] = useState('');
  const [status, setStatus] = useState('all');
  const [editor, setEditor] = useState<Role | 'new' | null>(null);
  const [deleting, setDeleting] = useState<Role | null>(null);
  useInitialRead(() => void request.run(() => mockRequest('listRoles', account!.user.id), setLoaded));
  const needle = search.trim().toLowerCase();
  const filtered = roles.filter(role => (status === 'all' || (role.enabled !== false) === (status === 'enabled'))
    && [role.name, role.code ?? role.id].some(value => value.toLowerCase().includes(needle)))
    .sort((a, b) => (a.order ?? 100) - (b.order ?? 100) || a.name.localeCompare(b.name, 'zh'));
  const role = filtered.find(item => item.id === selectedRole) ?? filtered[0];
  const writable = can('roles.write');
  function selectSaved(item: Role) { selectRole(item.id); setEditor(null); setStatus('all'); setSearch(''); }
  function setDraft(roleId: string, draft: GrantDraft | null, expected?: GrantDraft) {
    if (draft) selectRole(roleId);
    setDrafts(current => {
      if (expected && current.get(roleId) !== expected) return current;
      const next = new Map(current);
      if (draft) next.set(roleId, draft);
      else next.delete(roleId);
      return next;
    });
  }
  return <>
    {request.notice}
    {loaded && <div className="role-layout">
      <section className="panel role-list" aria-label="角色列表">
        <div className="panel-head">
          <div><h2>角色</h2><p>共 {filtered.length} 个</p></div>
          <PanelActions>
            {writable && canApi('roles.add') && <IconAction kind="add" label="新建角色" onClick={() => setEditor('new')} />}
          </PanelActions>
        </div>
        <div className="role-list-filters">
          <input className="role-search" type="search" aria-label="搜索角色" placeholder="搜索名称或业务编码" value={search} onChange={e => setSearch(e.target.value)} />
          <select aria-label="按角色状态筛选" value={status} onChange={e => setStatus(e.target.value)}>
            <option value="all">全部状态</option><option value="enabled">启用</option><option value="disabled">停用</option>
          </select>
        </div>
        {filtered.map(item => <button key={item.id} type="button" className="role-row" aria-pressed={item.id === role?.id}
          onClick={() => selectRole(item.id)}>
          <span className="role-icon"><ShieldCheck size={16} aria-hidden="true" /></span>
          <span><b>{item.name}</b><small>{item.enabled === false ? '已停用' : item.system ? '内置' : '自定义'} · {(memberCounts[item.id] ?? 0)} 名成员{drafts.has(item.id) && ' · 有草稿'}</small></span>
          <ChevronRight size={14} aria-hidden="true" />
        </button>)}
      </section>
      {role ? <div className="role-details">
        <div className="panel role-profile"><div><b>{role.name}</b>
          <small>{role.code ?? role.id} · 排序 {role.order ?? 100} · {role.enabled === false ? '已停用' : '已启用'}</small></div>
          <div className="actions">{!role.system && writable && canApi('roles.update') && <IconAction kind="edit" label="编辑角色" onClick={() => setEditor(role)} />}
            {!role.system && writable && canApi('roles.delete') && <IconAction kind="remove" label="删除角色" onClick={() => setDeleting(role)} />}</div>
        </div>
        <PermissionEditor key={role.id} role={role} draft={drafts.get(role.id)} setEdit={(draft, expected) => setDraft(role.id, draft, expected)} />
      </div> : <div className="panel empty">没有匹配的角色。</div>}
    </div>}
    {editor && writable && <RoleDrawer role={editor === 'new' ? undefined : editor} close={() => setEditor(null)} done={selectSaved} />}
    {deleting && writable && <DeleteRole role={deleting} members={memberCounts[deleting.id] ?? 0}
      close={() => setDeleting(null)} done={() => { setDraft(deleting.id, null); setDeleting(null); }} />}
  </>;
}

const tabNames: Record<GrantTab, string> = { rules: '菜单与按钮', apis: '接口授权', apps: '应用能力' };
const tabHelp: Record<GrantTab, string> = {
  rules: '控制角色可以访问的页面和使用的按钮。页面发出的请求还需具备对应接口权限。',
  apis: '控制角色可以调用的接口。业务操作还需具备对应的菜单、按钮或应用能力授权。',
  apps: '为角色分配某个应用的操作。该应用需先提供这项能力，角色还需获授对应接口。',
};
const tabs = Object.keys(tabNames) as GrantTab[];
const emptyAutomatic = { rules: [], apps: [] };
function selections(role: Role): GrantSelections {
  return { rules: role.permissions, apis: role.apiIds ?? [], scope: role.grantableRoleIds ?? [],
    apps: Object.entries(role.appGrants ?? {}).flatMap(([app, caps]) => [app, ...caps.map(cap => app + '/' + cap)]) };
}
function appMap(apps: ApplicationDefinition[], ids: string[]): AppGrants {
  const result: AppGrants = {};
  for (const app of apps) {
    const caps = ids.filter(id => id.startsWith(app.id + '/')).map(id => id.slice(app.id.length + 1));
    if (ids.includes(app.id) || caps.length) result[app.id] = caps;
  }
  return result;
}

function automaticGrants(previous: string[], normalized: string[], chosen: string[], explicitlyAdded: string[]) {
  const direct = new Set(chosen);
  const earlier = new Set(previous);
  const requested = new Set(explicitlyAdded);
  return normalized.filter(id => !requested.has(id) && (earlier.has(id) || !direct.has(id)));
}

function GrantChangeItems({ label, items }: { label: string; items: string[] }) {
  if (!items.length) return null;
  return <div className="grant-change-items" role="group" aria-label={label}>
    <small>{label}</small><ul>{items.map((item, index) => <li key={index + ':' + item}>{item}</li>)}</ul>
  </div>;
}

function PermissionEditor({ role, draft, setEdit }: {
  role: Role; draft?: GrantDraft; setEdit: (draft: GrantDraft | null, expected?: GrantDraft) => void;
}) {
  const { can, canApi, account, catalog, roles } = useDirectory();
  const editable = !role.system && can('roles.write') && canApi('roles.permissions');
  const edit = editable ? draft : undefined;
  const manageScope = editable && !!account && systemAdmin(account.role);
  const [params] = useSearchParams();
  const [tab, setTab] = useState<GrantTab>(() => params.get('tab') === 'apps' ? 'apps' : 'rules');
  const [message, setMessage] = useState('');
  const [review, setReview] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const tabId = useId();
  const reviewPane = useRef<HTMLDivElement>(null);
  const trees = useMemo(() => grantTrees(catalog), [catalog]);
  const catalogRuleId = appCatalogId(catalog, appCatalogRule.read);
  const catalogPath = catalog.rules.find(rule => rule.id === catalogRuleId && !rule.hidden)?.path;
  const canOpenCatalog = catalogPath && can(catalogRuleId) && canApi(appCatalogId(catalog, appCatalogOperations.read));
  const original = selections(edit?.base ?? role);
  const values = edit?.values ?? original;
  const automatic = edit?.automatic ?? emptyAutomatic;
  const differences = tabs.map(key => {
    const names = new Map(allNodes(trees[key]).map(node => {
      const appendId = key === 'apis' || (key === 'apps' && node.id?.includes('/'));
      return [node.id, appendId ? `${node.label} · ${node.id}` : node.label];
    }));
    const label = (id: string) => names.get(id) ?? id;
    const addedIds = values[key].filter(id => !original[key].includes(id));
    const implicit = key === 'apis' ? [] : automatic[key];
    return {
      name: tabNames[key],
      added: addedIds.filter(id => !implicit.includes(id)).map(label),
      included: addedIds.filter(id => implicit.includes(id)).map(label),
      includedLabel: key === 'apps' ? '自动带入应用入口' : '自动带入上级规则',
      removed: original[key].filter(id => !values[key].includes(id)).map(label),
    };
  });
  const scopeName = (id: string) => roles.find(item => item.id === id)?.name ?? id;
  const addedRoles = values.scope.filter(id => !original.scope.includes(id)).map(scopeName);
  const removedRoles = original.scope.filter(id => !values.scope.includes(id)).map(scopeName);
  const groups = [{ name: '可授予角色', added: addedRoles, removed: removedRoles, included: [], includedLabel: '' }, ...differences]
    .filter(change => change.added.length || change.removed.length || change.included.length);
  const changeCount = groups.reduce((count, change) => count + change.added.length + change.removed.length + change.included.length, 0);
  const dirty = changeCount > 0;
  const stale = !!edit && ((edit.base.revision ?? 0) !== (role.revision ?? 0) || edit.catalogRevision !== catalog.revision);
  useEffect(() => {
    if (review && !stale) reviewPane.current?.focus({ preventScroll: true });
  }, [review, stale]);
  function change(ids: string[], field: keyof GrantSelections, explicitlyAdded: string[] = []) {
    const next = { ...values, [field]: ids };
    const implicit = { ...automatic };
    if (field === 'rules') {
      next.rules = withAncestors(ids, catalog.rules);
      implicit.rules = automaticGrants(automatic.rules, next.rules, ids, explicitlyAdded);
    }
    if (field === 'apps') {
      next.apps = Object.entries(appMap(catalog.appCatalog.apps, ids)).flatMap(([app, caps]) => [app, ...caps.map(cap => app + '/' + cap)]);
      implicit.apps = automaticGrants(automatic.apps, next.apps, ids, explicitlyAdded);
    }
    const unchanged = (Object.keys(original) as (keyof GrantSelections)[]).every(key =>
      next[key].length === original[key].length && next[key].every(id => original[key].includes(id)));
    setEdit(unchanged ? null : {
      base: edit?.base ?? role, catalogRevision: edit?.catalogRevision ?? catalog.revision, values: next, automatic: implicit,
    });
    setMessage(''); setError(null); setReview(false);
  }
  async function save() {
    if (!edit || busy || stale) return;
    setError(null);
    if (!review) { setReview(true); return; }
    setBusy(true);
    try {
      await mockRequest('saveRoleGrants', account!.user.id, edit.base, values.rules, values.apis, edit.catalogRevision,
        appMap(catalog.appCatalog.apps, values.apps), manageScope ? values.scope : undefined);
      setEdit(null, edit); setReview(false); setMessage('权限已保存');
    }
    catch (cause) { setError(cause); }
    finally { setBusy(false); }
  }
  return <section className="panel perms" aria-label="权限配置">
    <div className="panel-head"><div><h2>权限配置</h2><p>{role.description || '暂无角色说明。'}</p></div>
      <span className={'badge ' + (role.system ? '' : 'green')}><i />{role.system ? '内置角色' : '自定义角色'}</span></div>
    {manageScope && <fieldset className="role-delegation" disabled={busy || stale}><legend>可授予角色</legend>
      <p>此角色的成员可以把勾选的角色分配给其他用户或新入职员工。</p>
      {roles.filter(item => !item.system && (item.enabled !== false || original.scope.includes(item.id))).map(item =>
        <label key={item.id}><input type="checkbox" checked={values.scope.includes(item.id)}
          disabled={item.enabled === false && !values.scope.includes(item.id)} onChange={e =>
            change(e.target.checked ? [...values.scope, item.id] : values.scope.filter(id => id !== item.id), 'scope')} /> {item.name}{item.enabled === false ? '（已停用）' : ''}</label>)}
    </fieldset>}
    <div className="role-tabs" role="tablist" aria-label="授权类型">{tabs.map((key, index) => <button key={key} role="tab"
      id={tabId + key} aria-controls={tabId + '-panel'} tabIndex={tab === key ? 0 : -1} aria-selected={tab === key}
      onKeyDown={event => {
        const offsets = { ArrowLeft: (index + 2) % 3, ArrowRight: (index + 1) % 3, Home: 0, End: 2 };
        const target = offsets[event.key as keyof typeof offsets];
        if (target === undefined) return;
        event.preventDefault();
        setTab(tabs[target]);
        document.getElementById(tabId + tabs[target])?.focus();
      }}
      onClick={() => setTab(key)}>{tabNames[key]}</button>)}</div>
    <div className="role-tab-help">
      <p>{tabHelp[tab]}</p>
      {tab === 'apps' && canOpenCatalog && <Link className="text-button" to={catalogPath}>维护应用和能力项</Link>}
    </div>
    <RoleGrantTree key={tab} panelId={tabId + '-panel'} labelledBy={tabId + tab} tab={tab} tree={trees[tab]} selected={values[tab]}
      editable={editable && !stale && !busy} onChange={(ids, added) => change(ids, tab, added)} />
    <div className={'perm-save-area' + (editable && (dirty || stale) ? ' perm-save-sticky' : '')}>
      {editable && review && !stale && <div ref={reviewPane} className="change-preview grant-review" role="region" aria-label="待确认的权限差异" tabIndex={0}>
        <h3>确认权限变更 · {role.name}</h3>
        {groups.map(({ name, added, included, includedLabel, removed }) => <section key={name} className="grant-review-group" role="group" aria-label={name}>
          <h4>{name}</h4>
          <GrantChangeItems label="新增" items={added} />
          <GrantChangeItems label={includedLabel} items={included} />
          <GrantChangeItems label="移除" items={removed} />
        </section>)}
      </div>}
      <RetryNotice error={error} onRetry={save} />
      <div className="perm-foot"><span className="quiet" role="status">{stale ? '权限已更新，请取消草稿并核对最新设置。' : dirty ? `${role.name} · ${changeCount} 项未保存的变更` : message || (editable ? '权限保存后立即生效' : '当前权限仅供查看')}</span>
        {editable && <div className="actions">
          <Action label="取消" isDisabled={busy || (!dirty && !stale)} onClick={() => { setEdit(null); setReview(false); setError(null); setMessage('已撤销未保存的修改'); }} />
          <Action label={review ? '确认修改权限' : '保存权限'} variant="primary" isDisabled={!dirty || busy || stale}
            onClick={save} />
        </div>}
      </div>
    </div>
  </section>;
}

function RoleDrawer({ role, close, done }: { role?: Role; close: () => void; done: (role: Role) => void }) {
  const { account } = useDirectory();
  const [name, setName] = useState(role?.name ?? '');
  const [description, setDescription] = useState(role?.description ?? '');
  const [code, setCode] = useState(role?.code ?? role?.id ?? '');
  const [order, setOrder] = useState(String(role?.order ?? 100));
  const [enabled, setEnabled] = useState(role?.enabled !== false);
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const form = useId();
  async function submit() {
    if (busy || !account) return;
    setBusy(true); setError(null);
    try {
      const actor = account.user.id;
      const sort = order.trim() ? Number(order) : NaN;
      const saved = role ? await mockRequest('updateRole', actor, role, {name, description, code, order: sort, enabled})
        : await mockRequest('createRole', actor, name, description, code.trim() || undefined, sort);
      done(saved);
    } catch (cause) { setError(cause); } finally { setBusy(false); }
  }
  return <Drawer title={role ? '编辑角色' : '新建角色'} subtitle={role ? "设置角色资料与列表排序。" : "新角色自动获得当前已启用的默认规则和接口。"} onClose={close}
    footer={<><Action label="取消" onClick={close} /><Action label={role ? '保存角色资料' : '创建角色'} isDisabled={busy} variant="primary" type="submit" form={form} /></>}>
    <form id={form} className="editor-form" onSubmit={event => { event.preventDefault(); void submit(); }}>
      <TextInput label="角色名称" value={name} onChange={setName} isRequired hasAutoFocus size="lg" width="100%" />
      <TextInput label="业务编码" value={code} onChange={setCode} placeholder={role ? undefined : '留空时自动生成'} size="lg" width="100%" />
      <TextInput label="角色说明" value={description} onChange={setDescription} size="lg" width="100%" />
      <TextInput label="排序" value={order} onChange={setOrder} inputMode="numeric" size="lg" width="100%" />
      {role && <label className="form-select">角色状态<select value={enabled ? 'enabled' : 'disabled'} onChange={e => setEnabled(e.target.value === 'enabled')}>
        <option value="enabled">启用</option><option value="disabled">停用</option>
      </select></label>}
      {role && !enabled && <p className="quiet">停用后，此角色的成员将失去工作空间访问权限。</p>}
      <RetryNotice error={error} onRetry={submit} />
    </form>
  </Drawer>;
}

function DeleteRole({ role, members, close, done }: { role: Role; members: number; close: () => void; done: () => void }) {
  const { account } = useDirectory();
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  async function remove() {
    if (busy || !account) return;
    setBusy(true);
    try { await mockRequest('deleteRole', account.user.id, role); done(); }
    catch (cause) { setError(cause); } finally { setBusy(false); }
  }
  return <Drawer title="删除角色" subtitle={role.name} onClose={close} footer={<>
    <Action label="取消" onClick={close} /><Action label="确认删除角色" onClick={remove} isDisabled={busy || members > 0} />
  </>}><p>{members ? '此角色仍有 ' + members + ' 名成员，请先调整成员角色。' : '删除后，该角色及其授权配置将一并移除。'}</p>
    <RetryNotice error={error} onRetry={remove} />
  </Drawer>;
}

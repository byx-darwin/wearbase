import { useId, useRef, useState } from 'react';
import { ChevronDown, ChevronRight } from 'lucide-react';
import { TablePagination, useTablePagination } from '../components/TablePagination';
import { Action, Drawer, IconAction, PanelActions } from '../components/ui';
import { RetryNotice } from '../components/RetryNotice';
import { useDirectory } from '../data/store';
import { useInitialRead } from '../operations/request';
import { httpMethods, ruleTree, ruleTypeNames } from './catalog';
import type { ApiResource, Rule, RuleType } from './catalog';
import { mockRequest } from '../mock/client';
import { builtinApi, builtinRule, integrationPageAliases, pageDefinitions } from './seeds';
import './catalog.css';

type Kind = 'rules' | 'apis';
type Resource = ApiResource | Rule;
type Mode = 'create' | 'edit' | 'detail' | 'remove';
type Editor = { item: Resource; mode: Mode; revision: number };
const defaultRule: Rule = { id: '', title: '', type: 'directory', parentId: null, order: 10, enabled: true, hidden: false, isDefault: false };
const defaultApi: ApiResource = { id: '', group: '', description: '', method: 'GET', path: '', enabled: true, isDefault: false };
const defaultGrantHelp = '创建角色时，系统会自动授予已启用且可用的默认项。现有角色的授权在「角色权限」中维护。';

function RuleFields({ rule, rules, update, fixed, creating }: { rule: Rule; rules: Rule[]; update: (v: Rule) => void; fixed: boolean; creating: boolean }) {
  const defaultHelp = useId();
  const descendants = new Set<string>([rule.id]);
  for (const { rule: item } of ruleTree(rules)) if (item.parentId && descendants.has(item.parentId)) descendants.add(item.id);
  const fixedParent = fixed && rule.type === 'button' ? rule.parentId : null;
  const parents = rules.filter(item => !descendants.has(item.id) &&
    (item.id === fixedParent || item.type === (rule.type === 'button' ? 'menu' : 'directory')));
  return <>
    <label>规则标识<input required value={rule.id} disabled={!creating} onChange={e => update({ ...rule, id: e.target.value })} placeholder="custom.orders" /></label>
    <label>名称<input required value={rule.title} onChange={e => update({ ...rule, title: e.target.value })} /></label>
    <div className="catalog-pair">
      <label>类型<select value={rule.type} disabled={fixed} onChange={e => update({ ...rule, type: e.target.value as RuleType, parentId: null })}>
        {Object.entries(ruleTypeNames).map(([key, title]) => <option value={key} key={key}>{title}</option>)}
      </select></label>
      <label>排序权重<input type="number" required step="1" value={Number.isFinite(rule.order) ? rule.order : ''} onChange={e => update({ ...rule, order: e.target.valueAsNumber })} /></label>
    </div>
    <label>{rule.type === 'button' ? '所属菜单' : '父级规则'}<select value={rule.parentId ?? ''} required={rule.type === 'button'} disabled={fixed && rule.type === 'button'} onChange={e => update({ ...rule, parentId: e.target.value || null })}>
      <option value="">{rule.type === 'button' ? '请选择所属菜单' : '顶层'}</option>
      {parents.map(parent => <option value={parent.id} key={parent.id}>{parent.title} · {parent.id}</option>)}
    </select></label>
    {rule.type !== 'button' && <label>路由路径<input value={rule.path ?? ''} required={rule.type === 'menu'} disabled={fixed && rule.type === 'menu'}
      onChange={e => update({ ...rule, path: e.target.value })} placeholder="/orders" /></label>}
    {rule.type === 'menu' && <label>页面组件<select value={rule.component ?? ''} required disabled={fixed} onChange={e => update({ ...rule, component: e.target.value })}>
      <option value="">请选择已注册组件</option>
      {pageDefinitions.filter(page => !integrationPageAliases[page.component] || page.component === rule.component)
        .map(page => <option key={page.component} value={page.component}>{page.title} · {page.component}</option>)}
    </select></label>}
    {rule.type === 'directory' && <label>重定向路径<select value={rule.redirect ?? ''} onChange={e => update({ ...rule, redirect: e.target.value })}>
      <option value="">无重定向</option>
      {rules.filter(item => item.type === 'menu' && item.path).map(item => <option value={item.path} key={item.id}>{item.title} · {item.path}</option>)}
    </select></label>}
    <div className="catalog-pair">
      <label>图标名称<input value={rule.icon ?? ''} onChange={e => update({ ...rule, icon: e.target.value })} placeholder="Users" /></label>
      <label>国际化键<input value={rule.locale ?? ''} onChange={e => update({ ...rule, locale: e.target.value })} placeholder="menu.orders" /></label>
    </div>
    <div className="catalog-flags">
      <label><input type="checkbox" checked={rule.enabled} onChange={e => update({ ...rule, enabled: e.target.checked })} />启用</label>
      {rule.type !== 'button' && <label><input type="checkbox" checked={rule.hidden} onChange={e => update({ ...rule, hidden: e.target.checked })} />在导航中隐藏</label>}
      <label><input type="checkbox" checked={rule.isDefault} aria-describedby={defaultHelp}
        onChange={e => update({ ...rule, isDefault: e.target.checked })} />新角色默认授权</label>
    </div>
    <small id={defaultHelp}>{defaultGrantHelp}</small>
  </>;
}

function ApiFields({ api, update, fixed, creating }: { api: ApiResource; update: (a: ApiResource) => void; fixed: boolean; creating: boolean }) {
  const defaultHelp = useId();
  return <>
    <label>API 标识<input required disabled={!creating} value={api.id} onChange={e => update({ ...api, id: e.target.value })} placeholder="orders.list" /></label>
    <label>分组<input required value={api.group} onChange={e => update({ ...api, group: e.target.value })} /></label>
    <label>说明<input required value={api.description} onChange={e => update({ ...api, description: e.target.value })} /></label>
    <label>请求方法<select disabled={fixed} value={api.method} onChange={e => update({ ...api, method: e.target.value })}>
      {httpMethods.map(method => <option key={method}>{method}</option>)}
    </select></label>
    <label>接口路径<input required disabled={fixed} value={api.path} onChange={e => update({ ...api, path: e.target.value })} placeholder="/api/orders/:id" /></label>
    <div className="catalog-flags">
      <label><input type="checkbox" checked={api.enabled} onChange={e => update({ ...api, enabled: e.target.checked })} />启用</label>
      <label><input type="checkbox" checked={api.isDefault} aria-describedby={defaultHelp}
        onChange={e => update({ ...api, isDefault: e.target.checked })} />新角色默认授权</label>
    </div>
    <small id={defaultHelp}>{defaultGrantHelp}</small>
  </>;
}

function CatalogDrawer({ editor, rules, close, done }: { editor: Editor; rules: Rule[]; close: () => void; done: (saved?: Resource) => void }) {
  const { account, can, canApi, catalog } = useDirectory();
  const [draft, setDraft] = useState(editor.item);
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const guard = useRef(false);
  const formId = useId();
  const isRule = 'type' in draft;
  const kind = isRule ? 'rules' : 'apis';
  const noun = isRule ? '规则' : 'API';
  const removing = editor.mode === 'remove';
  const creating = editor.mode === 'create';
  const fixed = isRule ? !!builtinRule(catalog, editor.item.id) : !!builtinApi(catalog, editor.item.id);
  const allowed = can(isRule ? 'rules.manage' : 'apis.manage') && canApi('catalog.' + kind + '.' + (removing ? 'remove' : 'save'));
  const readonly = editor.mode === 'detail' || !allowed;
  const title = ({ create: '新增', edit: '编辑', detail: '查看', remove: '删除' })[editor.mode] + (isRule ? '规则' : ' API');
  async function submit() {
    if (guard.current || !account || readonly) return;
    guard.current = true;
    setBusy(true); setError(null);
    try {
      const actor = account.user.id;
      if (removing) await mockRequest(isRule ? 'removeRule' : 'removeApi', actor, editor.item.id, editor.revision);
      else if ('type' in draft) await mockRequest('saveRule', actor, draft, editor.revision, creating ? null : editor.item.id);
      else await mockRequest('saveApi', actor, draft, editor.revision, creating ? null : editor.item.id);
      done(removing ? undefined : draft);
    } catch (cause) { setError(cause); }
    finally { guard.current = false; setBusy(false); }
  }
  function update(value: Resource) { setDraft(value); setError(null); }
  return <Drawer title={title} subtitle={creating ? (isRule ? '设置规则层级、显示方式与授权属性。' : '登记角色可授权的接口资源。') : editor.item.id}
    onClose={() => { if (!busy) close(); }}
    footer={<><Action label={readonly ? '关闭' : '取消'} isDisabled={busy} onClick={close} />
      {!readonly && <Action label={removing ? '确认删除' : '保存' + (isRule ? '规则' : ' API')} type="submit" form={formId} variant="primary" isDisabled={busy} />}</>}>
    <form id={formId} onSubmit={e => { e.preventDefault(); void submit(); }}>
      {removing ? <p>删除“{'type' in draft ? draft.title : draft.description}”后，将同时移除角色中的对应{noun}授权。</p> :
        <fieldset className="catalog-fields" disabled={readonly || busy}>
          {'type' in draft ? <RuleFields rule={draft} rules={rules} update={update} fixed={fixed} creating={creating} /> :
            <ApiFields api={draft} update={update} fixed={fixed} creating={creating} />}
        </fieldset>}
    </form>
    <RetryNotice error={error} onRetry={submit} />
  </Drawer>;
}

function CatalogScreen({ kind }: { kind: Kind }) {
  const { account, can, canApi, catalog } = useDirectory();
  const [resources, setResources] = useState<Resource[]>([]);
  const [revision, setRevision] = useState<number>();
  const [editor, setEditor] = useState<Editor>();
  const [error, setError] = useState<unknown>(null);
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState('');
  const [status, setStatus] = useState('');
  const [group, setGroup] = useState('');
  const [defaults, setDefaults] = useState('');
  const [branchOverrides, setBranchOverrides] = useState(() => new Map<string, boolean>());
  const [busy, setBusy] = useState(false);
  const loading = useRef(false);
  const rules = kind === 'rules';
  async function load() {
    if (!account || loading.current) return;
    loading.current = true;
    setBusy(true); setError(null);
    try {
      const result = await mockRequest(rules ? 'readRules' : 'readApis', account.user.id);
      setResources(result.resources);
      setRevision(result.revision);
    } catch (cause) {
      setResources([]); setRevision(undefined); setError(cause);
    } finally { setBusy(false); loading.current = false; }
  }
  useInitialRead(() => void load());
  const manage = can(rules ? 'rules.manage' : 'apis.manage');
  const edit = manage && canApi('catalog.' + kind + '.save');
  const remove = manage && canApi('catalog.' + kind + '.remove');
  const ruleItems = resources.filter((item): item is Rule => 'type' in item);
  const entries: { item: Resource; depth: number }[] = rules
    ? ruleTree(ruleItems).map(({ rule, depth }) => ({ item: rule, depth }))
    : resources.map(item => ({ item, depth: 0 }));
  const needle = query.toLowerCase().trim();
  const byId = new Map(ruleItems.map(rule => [rule.id, rule]));
  const childCounts = new Map<string, number>();
  for (const rule of ruleItems) {
    if (rule.parentId) childCounts.set(rule.parentId, (childCounts.get(rule.parentId) ?? 0) + 1);
  }
  const expanded = (id: string) => branchOverrides.get(id) ?? (byId.get(id)?.type === 'directory');
  const filtering = Boolean(needle || filter || status || defaults || group);
  const shown = entries.filter(({ item }) => {
    if (!filtering && 'type' in item) {
      for (let parent = item.parentId; parent; parent = byId.get(parent)?.parentId ?? null) {
        if (!expanded(parent)) return false;
      }
    }
    if (!('type' in item) && group && group !== item.group) return false;
    if (defaults && item.isDefault !== (defaults === 'default')) return false;
    if (filter && ('type' in item ? item.type : item.method) !== filter) return false;
    if (status && item.enabled !== (status === 'enabled')) return false;
    const terms = 'type' in item ? [item.title, item.id, item.path, item.component] : [item.id, item.group, item.description, item.method, item.path];
    return terms.some(term => term?.toLowerCase().includes(needle));
  });
  const { rows: visible, total, page, pageSize, setPage, setPageSize } = useTablePagination(shown);
  const visibleIds = new Set(visible.map(({ item }) => item.id));
  const panelName = rules ? '规则清单' : 'API 清单';
  const typeColumn = rules ? '类型 / 权重' : '分组';
  const routeColumn = rules ? '路由 / 组件' : '请求方法 / 路径';
  function open(item: Resource, mode: Mode) { if (revision !== undefined) setEditor({ item, mode, revision }); }
  function savedResource(saved?: Resource) {
    if (saved && 'type' in saved && saved.parentId) {
      const parentId = saved.parentId;
      setBranchOverrides(current => {
        const next = new Map(current);
        for (let parent: string | null = parentId; parent; parent = byId.get(parent)?.parentId ?? null) next.set(parent, true);
        return next;
      });
    }
    setEditor(undefined);
    void load();
  }
  return <>
    <section className={rules ? 'panel catalog-panel rules-catalog' : 'panel catalog-panel'} aria-label={panelName}>
      <div className="catalog-filter">
        <label className="catalog-search"><span className="sr-only">{rules ? '搜索规则' : '搜索 API'}</span>
          <input type="search" value={query} onChange={e => { setQuery(e.target.value); setPage(1); }} placeholder={rules ? '搜索名称、标识或路由' : '搜索标识、分组、说明或路径'} /></label>
        <select aria-label={rules ? '筛选规则类型' : '筛选请求方法'} value={filter} onChange={e => { setFilter(e.target.value); setPage(1); }}>
          <option value="">{rules ? '全部类型' : '全部方法'}</option>
          {rules ? Object.entries(ruleTypeNames).map(([key, label]) => <option key={key} value={key}>{label}</option>) : httpMethods.map(m => <option key={m}>{m}</option>)}
        </select>
        {!rules && <select aria-label="筛选 API 分组" value={group} onChange={e => { setGroup(e.target.value); setPage(1); }}>
          <option value="">全部分组</option>
          {[...new Set(resources.flatMap(item => 'group' in item ? [item.group] : []))].sort().map(name => <option key={name}>{name}</option>)}
        </select>}
        <details className="catalog-advanced">
          <summary><ChevronDown size={15} aria-hidden="true" />高级筛选
            {(status || defaults) && <span className="badge">{Number(!!status) + Number(!!defaults)} 项</span>}</summary>
          <div className="catalog-advanced-fields">
            <select aria-label="筛选状态" value={status} onChange={e => { setStatus(e.target.value); setPage(1); }}>
              <option value="">全部状态</option><option value="enabled">已启用</option><option value="disabled">已停用</option>
            </select>
            <select aria-label="筛选默认授权" value={defaults} onChange={e => { setDefaults(e.target.value); setPage(1); }}>
              <option value="">全部授权方式</option><option value="default">新角色默认授权</option><option value="manual">手动授权</option>
            </select>
          </div>
        </details>
        {filtering && <IconAction kind="reset" label="重置筛选" onClick={() => {
          setQuery(''); setFilter(''); setStatus(''); setDefaults(''); setGroup(''); setPage(1);
        }} />}
        <PanelActions>
          <IconAction kind="refresh" label="重新读取" isDisabled={busy} onClick={() => void load()} />
          {edit && <IconAction kind="add" label={rules ? '新增规则' : '新增 API'}
            isDisabled={revision === undefined || busy} onClick={() => open(rules ? defaultRule : defaultApi, 'create')} />}
        </PanelActions>
      </div>
      {revision !== undefined && revision !== catalog.revision && <p className="catalog-note" role="status">资源目录已更新，请重新读取。</p>}
      <RetryNotice error={error} onRetry={load} />
      {busy && <p className="catalog-note" role="status">正在读取资源…</p>}
      {revision !== undefined && (shown.length ? <table className="catalog-table stacked-table" role="table"><thead><tr>
        <th scope="col">{rules ? '名称 / 标识' : '说明 / 标识'}</th><th scope="col">{typeColumn}</th>
        <th scope="col">{routeColumn}</th><th scope="col">状态</th><th scope="col">操作</th>
      </tr></thead><tbody>{visible.map(({ item, depth }) => {
        const fixed = rules ? !!builtinRule(catalog, item.id) : !!builtinApi(catalog, item.id);
        const children = filtering ? 0 : childCounts.get(item.id) ?? 0;
        const isExpanded = children > 0 && expanded(item.id);
        const parentId = 'type' in item ? item.parentId : null;
        const parent = parentId && (filtering || !visibleIds.has(parentId)) ? byId.get(parentId) : undefined;
        return <tr key={item.id} data-branch={children ? (isExpanded ? 'open' : 'closed') : undefined}>
          <td>{'type' in item ? <div className="catalog-rule-name" data-child={(!filtering && depth > 0) || undefined}
            style={{ marginInlineStart: filtering ? 0 : `min(${Math.min(depth, 6) * 16}px, 8vw)` }}>
            {children > 0 ? <button className="catalog-rule-title catalog-toggle" type="button"
              aria-expanded={isExpanded} aria-label={(isExpanded ? '收起' : '展开') + '子规则 ' + item.title}
              onClick={() => setBranchOverrides(current => new Map(current).set(item.id, !isExpanded))}>
              <span className="catalog-branch-arrow" aria-hidden="true">{isExpanded ? <ChevronDown size={15} /> : <ChevronRight size={15} />}</span>
              <b>{item.title}</b><span className="catalog-branch-state">{isExpanded ? '已展开' : '展开'} {children} 项</span>
            </button> : <div className="catalog-rule-title"><b>{item.title}</b></div>}
            <code>{item.id}</code>
            {parent && <small className="catalog-rule-parent">上级：{parent.title}</small>}
          </div> : <div><b>{item.description}</b><code>{item.id}</code></div>}</td>
          <td data-label={typeColumn}>{'type' in item ? ruleTypeNames[item.type] + ' · ' + item.order : item.group}</td>
          <td data-label={routeColumn}><div>{'type' in item
            ? <>{item.path || '—'}<small>{item.component || item.redirect}</small></>
            : <><b>{item.method}</b><code>{item.path}</code></>}</div></td>
          <td data-label="状态"><div><span className={'badge ' + (item.enabled ? 'green' : '')}>{item.enabled ? '启用' : '停用'}</span>
            {'type' in item && item.hidden && <small>隐藏</small>}{item.isDefault && <small>新角色默认授权</small>}</div></td>
          <td className="stacked-actions"><div className="catalog-actions">
            {edit ? <IconAction kind="edit" label="编辑" onClick={() => open(item, 'edit')} />
              : <IconAction kind="view" label="详情" onClick={() => open(item, 'detail')} />}
            {remove && !fixed && <IconAction kind="remove" label="删除" onClick={() => open(item, 'remove')} />}</div></td>
        </tr>;
      })}</tbody></table> : <div className="empty"><h2>没有匹配的资源</h2></div>)}
      {revision !== undefined && <TablePagination label={panelName} total={total} page={page} pageSize={pageSize}
        onPageChange={setPage} onPageSizeChange={setPageSize} pending={busy} />}
    </section>
    {editor && <CatalogDrawer editor={editor} rules={ruleItems} close={() => setEditor(undefined)}
      done={savedResource} />}
  </>;
}

export function RulePage() { return <CatalogScreen kind="rules" />; }
export function ApiPage() { return <CatalogScreen kind="apis" />; }

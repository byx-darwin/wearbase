import { ChevronDown } from 'lucide-react';
import { useId, useState } from 'react';
import { Link } from 'react-router-dom';
import { TablePagination, useTablePagination } from '../components/TablePagination';
import { Action, Drawer, IconAction, PanelActions } from '../components/ui';
import { useDirectory } from '../data/store';
import { mockRequest } from '../mock/client';
import { hasPageGrant } from '../navigation';
import { useInitialRead, useOperation } from '../operations/request';
import { pageDefinition } from './authorization';
import { appCatalogId, appCatalogOperations, appCatalogRule } from './seeds';
import type { ApplicationDefinition, CapabilityDefinition } from './appScopes';
import type { readApplicationCatalog } from './appCatalogRepository';
import './catalog.css';

type View = Awaited<ReturnType<typeof readApplicationCatalog>>;
const catalogTabs = [{ key: 'apps', label: '应用' }, { key: 'capabilities', label: '能力项' }] as const;
type CatalogTab = typeof catalogTabs[number]['key'];
type Editor =
  | { kind: 'app'; mode: 'create' | 'edit' | 'delete'; record: ApplicationDefinition; revision: number }
  | { kind: 'capability'; mode: 'create' | 'edit' | 'delete'; record: CapabilityDefinition; revision: number };

function EditorDrawer({ editor, view, stale, close, done }: {
  editor: Editor;
  view: View;
  stale: boolean;
  close: () => void;
  done: (view: View, feedback: string) => void;
}) {
  const { account } = useDirectory();
  const form = useId();
  const [name, setName] = useState(editor.record.name);
  const [id, setId] = useState(editor.record.id);
  const [group, setGroup] = useState(editor.kind === 'capability' ? editor.record.group : '');
  const [selected, setSelected] = useState(editor.kind === 'app' ? editor.record.capabilityIds : []);
  const request = useOperation();
  const isApplication = editor.kind === 'app';
  const deleting = editor.mode === 'delete';
  const creating = editor.mode === 'create';
  const item = isApplication ? '应用' : '能力项';
  const label = (deleting ? '删除' : creating ? '新增' : '编辑') + item;

  async function submit() {
    if (stale || !account) return;
    const actor = account.user.id;
    const { revision, record } = editor;
    await request.run(() => {
      if (editor.kind === 'app') {
        if (deleting) return mockRequest('deleteApplication', actor, record.id, revision);
        const draft = { id, name, capabilityIds: selected };
        if (creating) return mockRequest('createApplication', actor, draft, revision);
        return mockRequest('updateApplication', actor, draft, revision, record.id);
      }
      if (deleting) return mockRequest('deleteCapability', actor, record.id, revision);
      const draft = { id, name, group };
      if (creating) return mockRequest('createCapability', actor, draft, revision);
      return mockRequest('updateCapability', actor, draft, revision, record.id);
    }, result => done(result, item + (deleting ? '已删除' : '已保存')));
  }

  return <Drawer title={label} subtitle={editor.record.name || (isApplication ? '选择应用提供的能力项。' : '能力项可按应用授权，由业务页面接入具体操作。')}
    onClose={() => { if (!request.pending) close(); }} footer={<>
      <Action label="取消" isDisabled={request.pending} onClick={close} />
      <Action label={(deleting ? '确认删除' : '保存') + item} isDisabled={stale || request.pending}
        variant="primary" type="submit" form={form} />
    </>}>
    <form id={form} onSubmit={event => { event.preventDefault(); void submit(); }}>
      {deleting ? <p>{isApplication
        ? '删除后，该应用的演示业务数据和所有角色对该应用的授权会一并移除。'
        : '删除后，所有应用提供的该能力项和相关角色授权会一并移除。'}</p> :
        <fieldset className="catalog-fields" disabled={request.pending || stale}>
          <label>{isApplication ? '应用编码' : '能力编码'}<input required maxLength={64}
            value={id} disabled={!creating} onChange={event => setId(event.target.value)} /></label>
          <label>{isApplication ? '应用名称' : '能力名称'}<input required maxLength={80}
            value={name} onChange={event => setName(event.target.value)} /></label>
          {isApplication ?
            <fieldset className="app-catalog-options">
              <legend>提供的能力</legend>
              {view.capabilities.length ? view.capabilities.map(capability => <label key={capability.id}>
                <input type="checkbox" aria-label={capability.name} checked={selected.includes(capability.id)}
                  onChange={event => setSelected(event.target.checked ? [...selected, capability.id] : selected.filter(id => id !== capability.id))} />
                <span>{capability.name}<small>{capability.group} · {capability.id}</small></span>
              </label>) : <p>创建能力项后即可为应用选择。</p>}
              {!creating && <p className="quiet">取消勾选会撤回该应用下对应的角色授权。</p>}
            </fieldset> :
            <label>所属分组<input required maxLength={40} value={group} onChange={event => setGroup(event.target.value)} /></label>}
        </fieldset>}
    </form>
    {stale && <p role="alert">资源目录已更新，请关闭侧栏并重新读取。</p>}
    {request.notice}
  </Drawer>;
}

function CapabilitySummary({ capabilities }: { capabilities: CapabilityDefinition[] }) {
  if (!capabilities.length) return <span className="quiet">0 项能力</span>;
  const groups = new Map<string, CapabilityDefinition[]>();
  for (const capability of capabilities) {
    const group = groups.get(capability.group) ?? [];
    group.push(capability);
    groups.set(capability.group, group);
  }
  return <details className="app-capability-summary">
    <summary><ChevronDown size={15} aria-hidden="true" /><b>{capabilities.length} 项能力</b>
      <span>{Array.from(groups.keys()).join('、')}</span></summary>
    <dl>{Array.from(groups, ([group, items]) => <div key={group}><dt>{group}</dt>
      <dd><ul>{items.map(item => <li key={item.id}>{item.name}</li>)}</ul></dd></div>)}</dl>
  </details>;
}

export function AppCatalogPage() {
  const { account, catalog, can, canApi } = useDirectory();
  const request = useOperation();
  const [view, setView] = useState<View>();
  const [editor, setEditor] = useState<Editor>();
  const [status, setStatus] = useState('');
  const [tab, setTab] = useState<CatalogTab>('apps');
  const [search, setSearch] = useState<Record<CatalogTab, string>>({ apps: '', capabilities: '' });
  const tabId = useId();
  const editable = can(appCatalogId(catalog, appCatalogRule.write));
  const may = (operation: string) => editable && canApi(appCatalogId(catalog, operation));
  const stale = Boolean(view && view.revision !== catalog.revision);
  const actionsDisabled = !view || stale || request.pending;
  const appSearch = search.apps.trim().toLowerCase();
  const capabilitySearch = search.capabilities.trim().toLowerCase();
  const apps = view?.apps.filter(app => [app.name, app.id].some(value => value.toLowerCase().includes(appSearch))) ?? [];
  const capabilities = view?.capabilities.filter(item => [item.name, item.id, item.group]
    .some(value => value.toLowerCase().includes(capabilitySearch))) ?? [];
  const capabilityById = new Map(view?.capabilities.map(item => [item.id, item]));

  const appPages = useTablePagination(apps);
  const capabilityPages = useTablePagination(capabilities);

  function load() {
    const actor = account?.user.id;
    if (actor) return request.run(() => mockRequest('readApplicationCatalog', actor), setView);
  }
  useInitialRead(() => void load());
  const beginApp = () => view && setEditor({ kind: 'app', mode: 'create', record: { id: '', name: '', capabilityIds: [] }, revision: view.revision });
  const beginCapability = () => view && setEditor({ kind: 'capability', mode: 'create', record: { id: '', name: '', group: '' }, revision: view.revision });
  const showingApps = tab === 'apps';
  const activeLabel = showingApps ? '应用' : '能力项';
  const addAllowed = may(showingApps ? appCatalogOperations.saveApp : appCatalogOperations.saveCapability);
  const appActions = may(appCatalogOperations.saveApp) || may(appCatalogOperations.deleteApp);
  const capabilityActions = may(appCatalogOperations.saveCapability) || may(appCatalogOperations.deleteCapability);
  const rolePath = canApi('roles.list') && catalog.rules.find(rule => rule.path && !rule.hidden
    && pageDefinition(rule, catalog)?.component === 'roles' && hasPageGrant(rule, can, catalog))?.path;

  return <>
    <section className="panel app-catalog" aria-label="应用能力目录" aria-busy={request.pending}>
      <div className="panel-toolbar">
        <div className="tab-row" role="tablist" aria-label="目录类型">
          {catalogTabs.map(({ key, label }, index) => <button key={key} type="button" role="tab" id={tabId + key}
            className={tab === key ? 'tab current' : 'tab'} aria-selected={tab === key} aria-controls={tabId + key + '-panel'}
            tabIndex={tab === key ? 0 : -1} onClick={() => setTab(key)} onKeyDown={event => {
              const destinations: Partial<Record<string, number>> = { ArrowLeft: 1 - index, ArrowRight: 1 - index, Home: 0, End: 1 };
              const target = destinations[event.key];
              if (target === undefined) return;
              event.preventDefault();
              const next = catalogTabs[target].key;
              setTab(next);
              document.getElementById(tabId + next)?.focus();
            }}>{label}</button>)}
        </div>
        <PanelActions>
          <IconAction kind="refresh" label="重新读取" isDisabled={request.pending} onClick={() => void load()} />
          {addAllowed && <IconAction kind="add" label={'新增' + activeLabel} isDisabled={actionsDisabled}
            onClick={showingApps ? beginApp : beginCapability} />}
        </PanelActions>
      </div>
      <div className="catalog-filter app-catalog-filter">
        <label className="catalog-search"><span className="sr-only">搜索{activeLabel}</span>
          <input type="search" value={search[tab]} onChange={event => {
            const value = event.target.value;
            setSearch(previous => ({ ...previous, [tab]: value }));
            (showingApps ? appPages : capabilityPages).setPage(1);
          }} placeholder={showingApps ? '按应用名称或编码搜索' : '按能力名称、编码或分组搜索'} />
        </label>
        {rolePath && <Link className="text-button" to={{ pathname: rolePath, search: '?tab=apps' }}>前往角色授权</Link>}
      </div>
      <div className="panel-feedback">
        {request.pending && <p role="status">正在读取目录…</p>}
        {stale && !request.pending && <p role="status">资源目录已更新，请重新读取。</p>}
        {status && <p role="status">{status}</p>}
        {request.notice}
      </div>
      <div id={tabId + 'apps-panel'} role="tabpanel" aria-labelledby={tabId + 'apps'} hidden={!showingApps}>
        {view && showingApps && <section aria-label="应用清单">
          {apps.length ? <table className="catalog-table app-catalog-table stacked-table" role="table"><thead><tr>
            <th scope="col">名称 / 编码</th><th scope="col">提供的能力</th>{appActions && <th scope="col">操作</th>}
          </tr></thead>
            <tbody>{appPages.rows.map(app => <tr key={app.id}>
              <td><b>{app.name}</b><code>{app.id}</code></td>
              <td><CapabilitySummary capabilities={app.capabilityIds.map(id => capabilityById.get(id)).filter(item => item !== undefined)} /></td>
              {appActions && <td className="stacked-actions"><div className="catalog-actions">
                {may(appCatalogOperations.saveApp) && <IconAction kind="edit" label="编辑" isDisabled={actionsDisabled}
                  onClick={() => setEditor({ kind: 'app', mode: 'edit', record: app, revision: view.revision })} />}
                {may(appCatalogOperations.deleteApp) && <IconAction kind="remove" label="删除" isDisabled={actionsDisabled}
                  onClick={() => setEditor({ kind: 'app', mode: 'delete', record: app, revision: view.revision })} />}
              </div></td>}
            </tr>)}</tbody></table> : <div className="empty">没有匹配的应用。</div>}
          <TablePagination label="应用清单" total={appPages.total} page={appPages.page} pageSize={appPages.pageSize}
            onPageChange={appPages.setPage} onPageSizeChange={appPages.setPageSize} />
        </section>}
      </div>
      <div id={tabId + 'capabilities-panel'} role="tabpanel" aria-labelledby={tabId + 'capabilities'} hidden={showingApps}>
        {view && !showingApps && <section aria-label="能力项清单">
          {capabilities.length ? <table className="catalog-table app-catalog-table stacked-table" role="table"><thead><tr>
            <th scope="col">名称 / 编码</th><th scope="col">所属分组</th>{capabilityActions && <th scope="col">操作</th>}
          </tr></thead>
            <tbody>{capabilityPages.rows.map(capability => <tr key={capability.id}>
              <td><b>{capability.name}</b><code>{capability.id}</code></td>
              <td data-label="所属分组">{capability.group}</td>
              {capabilityActions && <td className="stacked-actions"><div className="catalog-actions">
                {may(appCatalogOperations.saveCapability) && <IconAction kind="edit" label="编辑" isDisabled={actionsDisabled}
                  onClick={() => setEditor({ kind: 'capability', mode: 'edit', record: capability, revision: view.revision })} />}
                {may(appCatalogOperations.deleteCapability) && <IconAction kind="remove" label="删除" isDisabled={actionsDisabled}
                  onClick={() => setEditor({ kind: 'capability', mode: 'delete', record: capability, revision: view.revision })} />}
              </div></td>}
            </tr>)}</tbody></table> : <div className="empty">没有匹配的能力项。</div>}
          <TablePagination label="能力项清单" total={capabilityPages.total} page={capabilityPages.page} pageSize={capabilityPages.pageSize}
            onPageChange={capabilityPages.setPage} onPageSizeChange={capabilityPages.setPageSize} />
        </section>}
      </div>
    </section>
    {editor && view && <EditorDrawer editor={editor} view={view} stale={editor.revision !== catalog.revision}
      close={() => setEditor(undefined)} done={(next, message) => { setView(next); setStatus(message); setEditor(undefined); }} />}
  </>;
}

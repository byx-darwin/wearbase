import { useEffect, useId, useRef, useState } from 'react';
import { Action, Drawer, IconAction, PanelActions } from '../components/ui';
import { TablePagination, useTablePagination } from '../components/TablePagination';
import { useDirectory } from '../data/store';
import { mockRequest } from '../mock/client';
import type { listLimits } from '../mock/operations';
import { limitEndpoints, operationCounterScope } from './model';
import type { Quota } from './model';
import { useInitialRead, useOperation } from './request';
import './limits.css';

const title = '接口限流规则';
type LimitsView = Awaited<ReturnType<typeof listLimits>>;
type Selection = LimitsView['endpoint'][number];
type Editor = { action: 'default'; rule: LimitsView['defaults'] } | { action: 'edit' | 'reset'; item: Selection };

const editorLabels = {
  default: { title: '设置默认额度', submit: '保存默认额度' },
  edit: { title: '编辑接口额度', submit: '保存接口额度' },
  reset: { title: '恢复默认额度', submit: '确认恢复默认' },
};
const scopeDescription = {
  public: '按该公开接口的总请求数计数。',
  application: '同一应用下，每位登录用户对该接口单独计数。',
  system: '每位登录用户对该接口单独计数。',
};

function LimitDrawer({ editor, defaults, inheritedCount, onList, onRule, close, done }: {
  editor: Editor;
  defaults: LimitsView['defaults'];
  inheritedCount: number;
  onList: (view: LimitsView) => void;
  onRule: (item: Selection) => void;
  close: () => void;
  done: (message: string) => void;
}) {
  const { account, can, canApi, catalog } = useDirectory();
  const actor = account!.user.id;
  const writable = can('limits.manage') && canApi('limits.set');
  const request = useOperation();
  const formId = useId();
  const [selected, setSelected] = useState(editor);
  const settingDefault = selected.action === 'default';
  const resetting = selected.action === 'reset';
  const rule = settingDefault ? selected.rule : selected.item.rule;
  const [seconds, setSeconds] = useState(String(rule.quota.windowSeconds));
  const [maximum, setMaximum] = useState(String(rule.quota.maxRequests));

  function fill(quota: Quota) {
    setSeconds(String(quota.windowSeconds));
    setMaximum(String(quota.maxRequests));
  }

  function reload() {
    if (selected.action === 'default') {
      void request.run(() => mockRequest('listLimits', actor), view => {
        onList(view);
        setSelected({ action: 'default', rule: view.defaults });
        fill(view.defaults.quota);
      });
      return;
    }
    const { action, item } = selected;
    void request.run(() => mockRequest('readLimit', actor, 'endpoint', item.id), latest => {
      setSelected({ action, item: latest });
      fill(latest.rule.quota);
    });
  }

  function save() {
    if (!writable) return;
    const quota = { windowSeconds: Number(seconds), maxRequests: Number(maximum) };
    if (selected.action === 'default') {
      void request.run(() => mockRequest('saveDefaultLimit', actor, quota, rule.revision), view => {
        onList(view);
        done('默认额度已保存。');
      });
      return;
    }
    const { item } = selected;
    void request.run(() => mockRequest('saveLimit', actor, 'endpoint', item.id, resetting ? null : quota, rule.revision), saved => {
      onRule({ ...item, rule: saved });
      done(resetting ? '已恢复接口默认额度。' : '额度已保存。');
    });
  }

  const labels = editorLabels[selected.action];
  const subtitle = settingDefault ? `当前有 ${inheritedCount} 个接口继承默认额度。` : selected.item.name + ' · ' + selected.item.id;
  const scope = !settingDefault && operationCounterScope(selected.item.id, catalog.apis.find(api => api.id === selected.item.id));

  return <Drawer title={labels.title} subtitle={subtitle}
    onClose={() => { if (!request.pending) close(); }}
    footer={<>
      <Action label="取消" isDisabled={request.pending} onClick={close} />
      <Action label={labels.submit} type="submit" form={formId}
        variant="primary" isDisabled={request.pending || !writable} />
    </>}>
    <form id={formId} className="limits-form" onSubmit={event => { event.preventDefault(); save(); }}>
      {settingDefault && <p className="limits-impact">设有自定义额度的接口继续使用自己的额度。</p>}
      {scope && <p className="limits-impact">{scopeDescription[scope]}</p>}
      {resetting ? <p>恢复后，该接口继承默认额度，每 {defaults.quota.windowSeconds} 秒允许 {defaults.quota.maxRequests} 次请求。</p> :
        <fieldset disabled={request.pending || !writable} className="limits-fields">
          <div className="ops-quota-fields">
            <label>窗口时长（秒）<input type="number" required min="1" max="3600" step="1" value={seconds}
              onChange={event => { request.clear(); setSeconds(event.target.value); }} /></label>
            <label>最大请求数<input type="number" required min="1" max="1000000" step="1" value={maximum}
              onChange={event => { request.clear(); setMaximum(event.target.value); }} /></label>
          </div>
          <div className="limits-reload"><IconAction kind="refresh" label="重新读取" size="lg" isDisabled={request.pending} onClick={reload} />
            <small>读取已保存的额度会覆盖当前填写值。</small></div>
        </fieldset>}
    </form>
    {request.notice}
  </Drawer>;
}

function LimitTable({ rows, writable, pending, onOpen }: {
  rows: Selection[];
  writable: boolean;
  pending: boolean;
  onOpen: (editor: Editor) => void;
}) {
  return <>
    <table className="ops-table limits-table stacked-table" role="table">
      <caption className="sr-only">{title}</caption>
      <thead><tr>
        <th scope="col">接口</th>
        <th scope="col">窗口时长（秒）</th>
        <th scope="col">最大请求数</th>
        <th scope="col">额度来源</th>
        {writable && <th scope="col">操作</th>}
      </tr></thead>
      <tbody>{rows.map(item => <tr key={item.id}>
        <td><strong>{item.name}</strong><code>{item.id}</code></td>
        <td data-label="窗口（秒）">{item.rule.quota.windowSeconds}</td>
        <td data-label="最大请求数">{item.rule.quota.maxRequests}</td>
        <td data-label="额度来源">
          <span className={'badge' + (item.rule.custom ? ' green' : '')}>{item.rule.custom ? '自定义额度' : '继承默认额度'}</span>
        </td>
        {writable && <td className="stacked-actions">
          <div className="limits-actions">
            <IconAction kind="edit" label="编辑" isDisabled={pending} onClick={() => onOpen({ action: 'edit', item })} />
            {item.rule.custom && <IconAction kind="reset" label="恢复默认"
              isDisabled={pending} onClick={() => onOpen({ action: 'reset', item })} />}
          </div>
        </td>}
      </tr>)}</tbody>
    </table>
    {!rows.length && <div className="empty"><h2>没有匹配的接口</h2></div>}
  </>;
}

export function LimitsPage() {
  const { account, can, canApi, catalog } = useDirectory();
  const writable = can('limits.manage') && canApi('limits.set');
  const listing = useOperation();
  const [view, setView] = useState<LimitsView>();
  const [query, setQuery] = useState('');
  const term = query.trim().toLowerCase();
  const shown = (view?.endpoint ?? []).filter(({ id, name }) => id.toLowerCase().includes(term) || name.toLowerCase().includes(term));
  const pagination = useTablePagination(shown);
  const [editor, setEditor] = useState<Editor>();
  const [status, setStatus] = useState('');
  const catalogAtRequest = useRef(catalog.revision);
  const selectedId = editor && editor.action !== 'default' ? editor.item.id : undefined;
  const missing = selectedId && !limitEndpoints(catalog.apis).some(item => item.code === selectedId);

  function load() {
    if (!account) return;
    catalogAtRequest.current = catalog.revision;
    return listing.run(() => mockRequest('listLimits', account.user.id), setView);
  }

  useInitialRead(() => void load());
  useEffect(() => {
    if (!editor && !listing.pending && catalogAtRequest.current !== catalog.revision) void load();
  }, [catalog.revision, editor, listing.pending]);
  useEffect(() => { if (missing) setEditor(undefined); }, [missing]);

  function open(next: Editor) {
    setStatus('');
    setEditor(next);
  }

  function updateRule(item: Selection) {
    setView(previous => previous && { ...previous, endpoint: previous.endpoint.map(entry => entry.id === item.id ? item : entry) });
  }

  function done(message: string) {
    setStatus(message);
    setEditor(undefined);
  }

  return <>
    <section className="panel limits-panel" aria-label={title} aria-busy={listing.pending}>
      <div className="panel-toolbar limits-toolbar" role="group" aria-label="限流配置工具栏">
        {view && <div className="limits-default">
          <div>
            <p className="limits-default-value"><strong>默认额度</strong>每 {view.defaults.quota.windowSeconds} 秒 {view.defaults.quota.maxRequests} 次</p>
            <details className="limits-scope"><summary>额度按什么范围计数</summary>
              <ul>
                <li>应用接口按应用、登录用户和接口分别计数。</li>
                <li>系统接口按登录用户和接口分别计数。</li>
                <li>公开接口按接口计数。</li>
              </ul>
            </details>
          </div>
          {writable && <IconAction kind="edit" label="设置默认额度" variant="secondary" isDisabled={listing.pending}
            onClick={() => open({ action: 'default', rule: view.defaults })} />}
        </div>}
        <label className="limits-search">
          <span className="sr-only">搜索接口</span>
          <input type="search" value={query} placeholder="搜索接口名称或标识" onChange={event => {
            setQuery(event.target.value); pagination.setPage(1);
          }} />
        </label>
        <PanelActions>
          <IconAction kind="refresh" label="重新读取" isDisabled={listing.pending} onClick={() => void load()} />
        </PanelActions>
      </div>
      <div className="panel-feedback">
        {listing.notice}
        {listing.pending && !view && <p role="status">正在读取限流规则…</p>}
        {status && <p className="limits-status" role="status">{status}</p>}
      </div>
      {view && <>
        <LimitTable rows={pagination.rows} writable={writable} pending={listing.pending} onOpen={open} />
        <TablePagination label={title} total={pagination.total} page={pagination.page} pageSize={pagination.pageSize}
          onPageChange={pagination.setPage} onPageSizeChange={pagination.setPageSize} pending={listing.pending} />
      </>}
    </section>
    {editor && view && !missing && <LimitDrawer editor={editor} defaults={view.defaults}
      inheritedCount={view.endpoint.filter(item => !item.rule.custom).length} onList={setView} onRule={updateRule}
      close={() => setEditor(undefined)} done={done} />}
  </>;
}

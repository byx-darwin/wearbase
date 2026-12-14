import { useRef, useState } from 'react';
import { ChevronDown } from 'lucide-react';
import { TablePagination } from '../components/TablePagination';
import { Action, IconAction } from '../components/ui';
import { auditPageSize, limitEndpoints, operationLabel } from './model';
import type { AuditEvent } from './model';
import { useInitialRead, useOperation } from './request';
import { mockRequest } from '../mock/client';
import { useDirectory } from '../data/store';

const initialFilters = { requestId: '', actor: '', operation: '', outcome: '', from: '', to: '' };
type Filters = typeof initialFilters;
const filterLabels: Record<keyof Filters, string> = {
  requestId: '请求 ID', actor: '操作者 ID', operation: '操作类型', outcome: '结果', from: '开始时间', to: '结束时间',
};
const filterKeys = Object.keys(filterLabels) as (keyof Filters)[];
const advancedKeys = ['actor', 'operation', 'from', 'to'] as const;
const timeFormat = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'medium', hour12: false });

export function AuditPage() {
  const { account, catalog } = useDirectory();
  const endpoints = limitEndpoints(catalog.apis);
  const names = new Map(endpoints.map(({ code, label }) => [code, label]));
  const request = useOperation();
  const [draft, setDraft] = useState(initialFilters);
  const [applied, setApplied] = useState(initialFilters);
  const [advanced, setAdvanced] = useState(() => window.matchMedia('(min-width: 641px)').matches);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(auditPageSize);
  const [result, setResult] = useState<{ rows: (AuditEvent & { actorName: string })[]; total: number }>();
  const searchInput = useRef<HTMLInputElement>(null);
  const appliedKeys = filterKeys.filter(key => applied[key]);
  const advancedCount = advancedKeys.filter(key => draft[key].trim()).length;
  const edited = filterKeys.some(key => draft[key].trim() !== applied[key]);

  function filterValue(key: keyof Filters) {
    const value = applied[key];
    if (key === 'operation') return names.get(value) ?? operationLabel(value);
    if (key === 'outcome') return value === 'success' ? '成功' : '已拒绝';
    if (key === 'from' || key === 'to') return value.replace('T', ' ');
    return value;
  }
  function change(key: keyof Filters, value: string) {
    request.clear();
    setDraft(previous => ({ ...previous, [key]: value }));
  }
  function load(filters: Filters, requested: number, size = pageSize) {
    const submitted = { ...filters, requestId: filters.requestId.trim(), actor: filters.actor.trim() };
    return request.run(() => mockRequest('auditList', account!.user.id, submitted, requested, size), response => {
      setResult(response);
      setApplied(submitted);
      setPage(response.current);
      setPageSize(size);
    });
  }
  function clearFilters() {
    setDraft(initialFilters);
    void load(initialFilters, 1);
  }
  useInitialRead(() => void load(initialFilters, 1));
  return (
    <section className="panel ops-panel" aria-label="审计记录查询">
      <form onSubmit={event => { event.preventDefault(); void load(draft, 1); }}>
        <fieldset className="ops-filters" disabled={request.pending}>
          <div className="audit-quick-filters">
            <label>请求 ID<input ref={searchInput} type="search" value={draft.requestId} onChange={e => change('requestId', e.target.value)} placeholder="REQ-…" /></label>
            <label>结果<select value={draft.outcome} onChange={e => change('outcome', e.target.value)}>
              <option value="">全部结果</option><option value="success">成功</option><option value="rejected">已拒绝</option>
            </select></label>
            <div className="ops-actions">
              <IconAction kind="search" type="submit" label="查询记录" size="lg" isDisabled={request.pending} />
              <IconAction kind="reset" label="重置筛选" size="lg" isDisabled={request.pending || (!edited && !appliedKeys.length)}
                onClick={clearFilters} />
            </div>
          </div>
          <details className="audit-advanced" open={advanced} onToggle={event => setAdvanced(event.currentTarget.open)}>
            <summary><ChevronDown size={15} aria-hidden="true" />高级筛选
              {advancedCount > 0 && <span className="badge">{advancedCount} 项</span>}</summary>
            <div className="audit-advanced-fields">
              <label>操作者 ID<input value={draft.actor} onChange={e => change('actor', e.target.value)} placeholder="输入用户 ID" /></label>
              <label>操作类型<select value={draft.operation} onChange={e => change('operation', e.target.value)}>
                <option value="">全部操作</option>
                {endpoints.map(item => <option key={item.code} value={item.code}>{item.label}</option>)}
              </select></label>
              <label>开始时间<input type="datetime-local" value={draft.from} onChange={e => change('from', e.target.value)} /></label>
              <label>结束时间<input type="datetime-local" min={draft.from || undefined} value={draft.to}
                onInvalid={() => setAdvanced(true)} onChange={e => change('to', e.target.value)} /></label>
            </div>
          </details>
        </fieldset>
      </form>
      {request.notice}
      {result && <div className="audit-result-state" role="status">
        {appliedKeys.length > 0 && <ul role="list" aria-label="已应用筛选">{appliedKeys.map(key => <li key={key}>
          <span>{filterLabels[key]}</span><b>{filterValue(key)}</b>
        </li>)}</ul>}
        {edited && <p>筛选条件已修改，请查询以更新结果。</p>}
      </div>}
      {result && (result.total ? <table className="ops-table stacked-table" role="table">
        <caption className="sr-only">审计查询结果</caption>
        <thead><tr><th scope="col">操作 / 请求 ID</th><th scope="col">操作者</th><th scope="col">对象</th>
          <th scope="col">结果</th><th scope="col">时间</th></tr></thead>
        <tbody>{result.rows.map(row => <tr key={row.requestId}>
          <td><strong>{names.get(row.operation) ?? operationLabel(row.operation)}</strong><code>{row.requestId}</code></td>
          <td data-label="操作者"><div>{row.actorName}{row.actor && <small>ID {row.actor}</small>}</div></td>
          <td data-label="对象">{row.target || '—'}</td>
          <td data-label="结果"><span className={'badge ' + (row.outcome === 'success' ? 'green' : 'amber')}>
            {row.outcome === 'success' ? '成功' : '已拒绝'}</span></td>
          <td data-label="时间"><time dateTime={new Date(row.time).toISOString()}>{timeFormat.format(row.time)}</time></td>
        </tr>)}</tbody>
      </table> : <div className="empty">
        <h2>{appliedKeys.length ? '没有匹配的审计记录' : '暂无审计记录'}</h2>
        {appliedKeys.length ? <Action label="清除筛选" size="sm" isDisabled={request.pending}
          onClick={() => { searchInput.current?.focus(); clearFilters(); }} /> : <p>操作产生的记录会显示在这里。</p>}
      </div>)}
      {result && <TablePagination label="审计记录" total={result.total} page={page} pageSize={pageSize} pending={request.pending}
        onPageChange={target => void load(applied, target)} onPageSizeChange={size => void load(applied, 1, size)} />}
      {request.pending && <p className="ops-loading" role="status">正在读取记录…</p>}
    </section>
  );
}

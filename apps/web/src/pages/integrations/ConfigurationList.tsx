import { useState, type ReactNode } from "react";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { Button } from "../../components/Button";
import { ListState } from "../../components/ListState";
import "./configuration.css";

export function ConfigurationPanel({ label, tabs, actions, children }: {
  label: string;
  tabs?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="wearbase-config-panel" aria-label={label}>
      {tabs || actions ? (
        <div className="wearbase-config-toolbar" role="group" aria-label={`${label}工具栏`}>
          {tabs}
          {actions ? <div className="wearbase-config-actions" role="group" aria-label="面板操作">{actions}</div> : null}
        </div>
      ) : null}
      {children}
    </section>
  );
}

export function ConfigurationList<T>({ label, tabs, actions, items, columns, renderRow, empty, feedback, pending, loading, error, onRetry }: {
  label: string;
  tabs: ReactNode;
  actions: ReactNode;
  items: readonly T[];
  columns: string[];
  renderRow: (item: T) => ReactNode;
  empty: ReactNode;
  feedback?: ReactNode;
  loading: boolean;
  pending: boolean;
  error: unknown;
  onRetry: () => void;
}) {
  const [requestedPage, setPage] = useState(1);
  const [size, setSize] = useState(10);
  const pages = Math.max(1, Math.ceil(items.length / size));
  const page = Math.min(requestedPage, pages);
  const first = (page - 1) * size;
  const visible = items.slice(first, first + size);
  const nearby = [...new Set([1, Math.max(1, page - 1), page, Math.min(pages, page + 1), pages])].sort((a, b) => a - b);

  return (
    <ConfigurationPanel label={label} tabs={tabs} actions={actions}>
      {feedback ? <div className="wearbase-config-feedback">{feedback}</div> : null}
      {loading ? <p className="wearbase-config-feedback" role="status">正在读取{label}…</p> : null}
      {error ? <ListState loading={false} error={error} onRetry={onRetry}>{null}</ListState> : null}
      {!loading && !error ? (
        <>
          <div className="wearbase-config-table-scroll" tabIndex={0}>
            <table className="wearbase-config-table" role="table" aria-label={label}>
              <thead role="rowgroup"><tr role="row">
                {columns.map((column) => <th key={column} scope="col" role="columnheader">{column}</th>)}
              </tr></thead>
              <tbody role="rowgroup">{visible.map(renderRow)}</tbody>
            </table>
          </div>
          {items.length === 0 ? <div className="wearbase-config-empty">{empty}</div> : null}
          <nav className="wearbase-config-pagination" aria-label={`${label}分页`}>
            <span aria-live="polite">{items.length ? `第 ${first + 1}–${Math.min(first + size, items.length)} 条，共 ${items.length} 条` : "共 0 条"}</span>
            <div className="wearbase-config-pager">
              <select className="wearbase-config-size" aria-label="每页条数" value={size} disabled={pending}
                onChange={(event) => { setSize(Number(event.target.value)); setPage(1); }}>
                {[10, 20, 50].map((count) => <option key={count} value={count}>每页 {count} 条</option>)}
              </select>
              <div className="wearbase-config-pages">
                <Button variant="ghost" className="wearbase-config-icon" aria-label="上一页" title="上一页"
                  disabled={pending || page === 1} onClick={() => setPage(page - 1)}><ChevronLeft size={16} aria-hidden="true" /></Button>
                {nearby.map((number, index) => (
                  <span className="wearbase-config-page-slot" key={number}>
                    {index > 0 && number - nearby[index - 1] > 1 ? <span aria-hidden="true">…</span> : null}
                    <Button variant="ghost" className="wearbase-config-icon" aria-label={`第 ${number} 页`}
                      aria-current={number === page ? "page" : undefined} disabled={pending}
                      onClick={() => setPage(number)}>{number}</Button>
                  </span>
                ))}
                <Button variant="ghost" className="wearbase-config-icon" aria-label="下一页" title="下一页"
                  disabled={pending || page === pages} onClick={() => setPage(page + 1)}><ChevronRight size={16} aria-hidden="true" /></Button>
              </div>
            </div>
          </nav>
        </>
      ) : null}
    </ConfigurationPanel>
  );
}

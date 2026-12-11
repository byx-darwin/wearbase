import { useEffect, useState } from 'react';
import { IconAction } from './ui';

const defaultPageSize = 10;
const pageSizes = [10, 20, 50];

export function useTablePagination<T>(items: readonly T[], initialPageSize = defaultPageSize) {
  const [requestedPage, setPage] = useState(1);
  const [pageSize, setSize] = useState(initialPageSize);
  const total = items.length;
  const page = Math.min(requestedPage, Math.max(1, Math.ceil(total / pageSize)));
  const start = (page - 1) * pageSize;

  useEffect(() => {
    if (requestedPage > page) setPage(page);
  }, [page, requestedPage]);

  function setPageSize(size: number) {
    setSize(size);
    setPage(1);
  }

  return { rows: items.slice(start, start + pageSize), total, page, pageSize, setPage, setPageSize };
}

export function TablePagination({ label, total, page, pageSize, onPageChange, onPageSizeChange, initialPageSize = defaultPageSize, pending = false }: {
  label: string;
  total: number;
  page: number;
  pageSize: number;
  onPageChange: (page: number) => void;
  onPageSizeChange: (size: number) => void;
  initialPageSize?: number;
  pending?: boolean;
}) {
  const pages = Math.max(1, Math.ceil(total / pageSize));
  const choices = [...new Set([1, Math.max(1, page - 1), page, Math.min(pages, page + 1), pages])]
    .sort((first, second) => first - second);
  const sizes = pageSizes.includes(initialPageSize) ? pageSizes : [initialPageSize, ...pageSizes];
  const first = (page - 1) * pageSize + 1;
  const last = Math.min(page * pageSize, total);

  return <nav className="pagination" aria-label={label + '分页'}>
    <span aria-live="polite">{total > 0 ? `第 ${first}–${last} 条，共 ${total} 条` : '共 0 条'}</span>
    <div className="pager">
      <select className="pagination-size" aria-label="每页条数" value={pageSize} disabled={pending}
        onChange={event => onPageSizeChange(Number(event.target.value))}>
        {sizes.map(size => <option key={size} value={size}>每页 {size} 条</option>)}
      </select>
      <div className="page-buttons">
        <IconAction kind="previous" label="上一页" isDisabled={pending || page === 1} onClick={() => onPageChange(page - 1)} />
        {choices.map((number, index) => <span className="page-slot" key={number}>
          {index > 0 && number - choices[index - 1] > 1 && <span aria-hidden="true">…</span>}
          <button type="button" className="page-number" aria-label={`第 ${number} 页`}
            aria-current={number === page ? 'page' : undefined} disabled={pending}
            onClick={() => { if (number !== page) onPageChange(number); }}>{number}</button>
        </span>)}
        <IconAction kind="next" label="下一页" isDisabled={pending || page === pages} onClick={() => onPageChange(page + 1)} />
      </div>
    </div>
  </nav>;
}

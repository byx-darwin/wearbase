import { useEffect, useId, useRef } from 'react';
import type { ReactNode } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { TablePagination, useTablePagination } from '../components/TablePagination';
import { Action, Drawer, IconAction } from '../components/ui';
import { useDirectory } from '../data/store';
import { integrationTabs } from '../navigation';
import { useOperation } from '../operations/request';
import { pageDefinition } from '../rbac/authorization';
import { IntegrationTabs } from './IntegrationTabs';
import './integrations.css';

export function ConfigurationList<T>({ section, name, columns, loaded, pending, reload, feedback, add, addId, actions, empty, items, renderRow }: {
  section: 'storage' | 'sms';
  name: string;
  columns: string[];
  loaded: boolean;
  pending: boolean;
  reload: () => void;
  feedback: ReactNode;
  add?: () => void;
  addId?: string;
  actions?: ReactNode;
  empty?: ReactNode;
  items: readonly T[];
  renderRow: (item: T) => ReactNode;
}) {
  const { rows, total, page, pageSize, setPage, setPageSize } = useTablePagination(items);

  return <section className="panel integration-list" aria-label={name}>
    <IntegrationTabs section={section}>
      {actions}
      <IconAction kind="refresh" label="重新读取" isDisabled={pending} onClick={reload} />
      {add && <IconAction id={addId} kind="add" label={`新增${name}`}
        isDisabled={pending} onClick={add} />}
    </IntegrationTabs>
    <div className="panel-feedback">
      {feedback}
      {!loaded && pending && <p role="status">正在读取{name}…</p>}
    </div>
    {loaded && <div className="table-scroll" tabIndex={0}>
      <table className="integration-table stacked-table" role="table">
        <thead><tr>{columns.map(column => <th key={column} scope="col">{column}</th>)}</tr></thead>
        <tbody>{rows.map(renderRow)}</tbody>
      </table>
    </div>}
    {loaded && empty && <div className="empty">{empty}</div>}
    {loaded && <TablePagination label={name} total={total} page={page} pageSize={pageSize}
      onPageChange={setPage} onPageSizeChange={setPageSize} />}
  </section>;
}

type CreateShortcut = 'storageBuckets' | 'smsTemplates';

export function ConfigurationLink({ section, component, children }: {
  section: 'storage' | 'sms'; component: CreateShortcut; children: ReactNode;
}) {
  const { catalog, can, canApi } = useDirectory();
  const target = integrationTabs(catalog, section, can, canApi)
    .find(tab => pageDefinition(tab, catalog)?.component === component)?.path;
  return target ? <Link className="text-button" to={target} state={{ createConfiguration: component }}>{children}</Link> : null;
}

export function useConfigurationCreateShortcut(component: CreateShortcut | undefined, loaded: boolean, add?: () => void) {
  const location = useLocation();
  const navigate = useNavigate();
  const handled = useRef<string>(undefined);
  const addId = useId();
  useEffect(() => {
    if (!component || !loaded || location.state?.createConfiguration !== component || handled.current === location.key) return;
    handled.current = location.key;
    if (add) {
      document.getElementById(addId)?.focus({ preventScroll: true });
      add();
    }
    navigate({ pathname: location.pathname, search: location.search, hash: location.hash }, {
      replace: true, state: { ...location.state, createConfiguration: undefined },
    });
  }, [add, addId, component, loaded, location, navigate]);
  return addId;
}

export function ConfigurationDrawer({ title, subtitle, submitLabel, submit, saved, close, children }: {
  title: string;
  subtitle: string;
  submitLabel: string;
  submit: () => Promise<unknown>;
  saved: () => void;
  close: () => void;
  children: ReactNode;
}) {
  const form = useId();
  const request = useOperation();

  return <Drawer title={title} subtitle={subtitle} onClose={() => { if (!request.pending) close(); }}
    footer={<>
      <Action label="取消" isDisabled={request.pending} onClick={close} />
      <Action label={submitLabel} type="submit" form={form} variant="primary" isDisabled={request.pending} />
    </>}>
    <form id={form} className="integration-form" onSubmit={event => {
      event.preventDefault();
      void request.run(submit, saved);
    }}>
      <fieldset className="integration-form" disabled={request.pending}>{children}</fieldset>
      {request.notice}
    </form>
  </Drawer>;
}

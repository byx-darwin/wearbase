import { useEffect, useId, useRef, useState } from 'react';
import type { ReactNode, Ref } from 'react';
import { Link } from 'react-router-dom';
import { ChevronDown, ClipboardList, Search } from 'lucide-react';
import { TablePagination, useTablePagination } from '../components/TablePagination';
import { Action, Avatar, IconAction } from '../components/ui';
import { RetryNotice } from '../components/RetryNotice';
import { useDirectory } from '../data/store';
import { mockRequest } from '../mock/client';
import { systemAdmin } from '../rbac/authorization';
import { canGrantRole } from '../rbac/roles';
import { enterpriseProviderName, enterpriseSetupPath } from './identity';
import { statusNames } from './model';
import type { ApplicationView, listApplications } from './model';
import { useRequest } from './useRequest';
import './style.css';
import './review.css';

type Summary = Awaited<ReturnType<typeof listApplications>>[number];
type Status = ApplicationView['status'];
type Decision = Exclude<Status, 'pending'>;
type StatusFilter = 'all' | Status;
const statusFilters: StatusFilter[] = ['pending', 'all', 'approved', 'rejected'];
const listPageSize = 8;
const shortDate = new Intl.DateTimeFormat('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const fullDate = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short', hourCycle: 'h23' });

function StatusLabel({ status }: { status: Status }) {
  return <span className={'review-status ' + status}>{statusNames[status]}</span>;
}

function ApplicationList({ mayList, rows, selected, isReading, detailBusy, mayReview, error, refresh, open, close,
  lookupControls, detail, detailId, detailHeading, uninitialized }: {
  mayList: boolean;
  uninitialized: boolean;
  rows?: Summary[];
  selected?: ApplicationView;
  isReading: boolean;
  detailBusy: boolean;
  mayReview: boolean;
  error: unknown;
  refresh: () => void;
  open?: (id: string) => void;
  close: () => void;
  lookupControls?: ReactNode;
  detail?: ReactNode;
  detailId: string;
  detailHeading: Ref<HTMLHeadingElement>;
}) {
  const heading = useId();
  const list = useRef<HTMLElement>(null);
  const selectedRow = useRef<HTMLButtonElement>(null);
  const [status, setStatus] = useState<StatusFilter>(mayReview ? 'pending' : 'all');
  const [search, setSearch] = useState('');
  const term = search.trim().toLowerCase();
  const matching = (rows ?? []).filter(row => !term ||
    [row.name, row.id, row.department].some(value => value?.toLowerCase().includes(term)));
  const shown = status === 'all' ? matching : matching.filter(row => row.status === status);
  const { rows: visible, total, page, pageSize, setPage, setPageSize } = useTablePagination(shown, listPageSize);
  const outsideResults = selected && !visible.some(row => row.id === selected.id);
  const displayed = outsideResults ? [{ ...selected, provider: selected.identity.provider }, ...visible] : visible;

  function closeDetail() {
    close();
    if (outsideResults) list.current?.querySelector<HTMLInputElement>('.review-lookup input')?.focus();
    else selectedRow.current?.focus();
  }

  return <section ref={list} className="panel review-queue" aria-labelledby={heading} aria-busy={isReading}>
    <header className="review-panel-head">
      <h2 id={heading}>{mayList ? '开通申请列表' : '按编号查阅申请'}</h2>
      {mayList && <IconAction kind="refresh" label="刷新列表" variant="ghost" isDisabled={isReading} onClick={refresh} />}
    </header>
    {(mayList || lookupControls) && <div className="review-toolbar">
      {mayList && <div className="review-list-filter">
        <span className="review-field-label" aria-hidden="true">筛选申请列表</span>
        <label className="review-search"><Search size={16} aria-hidden="true" /><span className="sr-only">搜索申请</span>
          <input type="search" placeholder="姓名、部门或申请编号" value={search}
            onChange={event => { setSearch(event.target.value); setPage(1); }} />
        </label>
      </div>}
      {lookupControls}
    </div>}
    {mayList && <div className="review-status-filters" role="group" aria-label="审批状态">
      {statusFilters.map(filter => {
        const label = filter === 'all' ? '全部' : statusNames[filter];
        const count = filter === 'all' ? matching.length : matching.filter(row => row.status === filter).length;
        return <button key={filter} type="button" aria-pressed={status === filter}
          onClick={() => { setStatus(filter); setPage(1); }}>{label}{rows && <small>{count}</small>}</button>;
      })}
    </div>}
    {isReading && !rows && <p className="review-list-message" role="status">正在读取申请…</p>}
    {Boolean(error) && <div className="review-list-message"><RetryNotice error={error} onRetry={refresh} /></div>}
    {displayed.length > 0 && <ul className="review-rows">{displayed.map(row => {
      const expanded = selected?.id === row.id;
      const content = <>
        <Avatar name={row.name} tone="mint" />
        <span className="review-row-data">
          <strong>{row.name}{row.example && <span className="review-example">示例</span>}</strong>
          <span className="review-row-meta">{enterpriseProviderName(row.provider)}{row.department && ' · ' + row.department}</span>
        </span>
        <small className="review-row-id" title={row.id}>{row.id}</small>
        <span className="review-row-state">
          {!expanded && <StatusLabel status={row.status} />}
          <time dateTime={new Date(row.submittedAt).toISOString()}>{shortDate.format(row.submittedAt)}</time>
        </span>
        {open && <ChevronDown className="review-row-chevron" size={16} aria-hidden="true" />}
      </>;
      return <li key={row.id}>
        {open ? <button type="button" className="review-row" aria-label={'查看 ' + row.name + ' 的申请'} aria-expanded={expanded}
          aria-controls={expanded ? detailId : undefined} ref={expanded ? selectedRow : undefined}
          disabled={detailBusy} onClick={() => { if (expanded) closeDetail(); else open(row.id); }}>{content}</button> :
          <div className="review-row">{content}</div>}
        {expanded && <section className="review-inline-detail" id={detailId} aria-labelledby={detailId + '-heading'}>
          <header className="review-inline-heading">
            <h3 ref={detailHeading} id={detailId + '-heading'} tabIndex={-1}>申请详情</h3>
            {selected?.example ? <small>示例申请</small> : outsideResults && mayList && <small>当前查看</small>}
            <IconAction kind="collapse" label="收起详情" isDisabled={detailBusy} onClick={closeDetail} />
          </header>
          {detail}
        </section>}
      </li>;
    })}</ul>}
    {rows && !visible.length && <div className="review-list-empty">
      <ClipboardList size={22} aria-hidden="true" />
      <p>{!rows.length ? '暂无开通申请' : status === 'pending' && !term ? '暂无待审批申请' : '没有符合条件的申请'}</p>
      {!rows.length && uninitialized && <Link to={enterpriseSetupPath} className="text-button">初始化企业登录以查看示例申请</Link>}
    </div>}
    {mayList && rows && <TablePagination label="申请列表" total={total} page={page} pageSize={pageSize} initialPageSize={listPageSize}
      onPageChange={setPage} onPageSizeChange={setPageSize} pending={isReading || detailBusy} />}
  </section>;
}

function ApplicationDetail({ app }: { app: ApplicationView }) {
  const [copyStatus, setCopyStatus] = useState('');
  async function copy() {
    try { await navigator.clipboard.writeText(app.id); setCopyStatus('已复制申请编号'); }
    catch { setCopyStatus('请选择编号手动复制'); }
  }
  return <div className="review-record">
    <dl className="review-meta">
      <div><dt>审批状态</dt><dd><StatusLabel status={app.status} /></dd></div>
      <div><dt>部门</dt><dd>{app.department || '未提供'}</dd></div>
      <div><dt>企业平台</dt><dd>{enterpriseProviderName(app.identity.provider)}</dd></div>
      <div><dt>平台用户 ID</dt><dd>{app.identity.subject}</dd></div>
      <div><dt>申请编号</dt><dd className="review-record-id"><code data-testid="application-id">{app.id}</code>
        <IconAction kind="copy" label="复制申请编号" onClick={() => void copy()} /></dd></div>
      <div><dt>提交时间</dt><dd><time dateTime={new Date(app.submittedAt).toISOString()}>{fullDate.format(app.submittedAt)}</time></dd></div>
      {app.reviewedAt && <div><dt>审批时间</dt><dd><time dateTime={new Date(app.reviewedAt).toISOString()}>{fullDate.format(app.reviewedAt)}</time></dd></div>}
    </dl>
    {copyStatus && <p role="status" className="review-copy-status">{copyStatus}</p>}
    <div className="review-reason"><h4>申请说明</h4><p>{app.reason}</p></div>
    {app.note && <div className="review-reason"><h4>审批备注</h4><p>{app.note}</p></div>}
    <small className="review-version">申请版本 {app.version ?? 1}</small>
  </div>;
}

export function ReviewPage() {
  const { account, can, canApi } = useDirectory();
  if (!account || !can('access.read')) return <p>无权查阅开通申请。</p>;
  const authKey = [account.user.id, can('access.review'), can('roles.read'), can('users.assign'),
    ...['access.list', 'access.lookup', 'access.review', 'roles.list', 'users.assign'].map(canApi)].join(':');
  return <ReviewContent key={authKey} />;
}

function ReviewContent() {
  const { account, roles, can, canApi, enterpriseMode } = useDirectory();
  const [rows, setRows] = useState<Summary[]>();
  const list = useRequest();
  const mayList = canApi('access.list');
  const mayLookup = canApi('access.lookup');
  const mayReview = can('access.review') && canApi('access.review');
  const mayAct = mayReview && mayLookup && !!enterpriseMode;
  const assign = can('users.assign') && can('roles.read') && canApi('roles.list') && canApi('users.assign');
  const [id, setId] = useState('');
  const [app, setApp] = useState<ApplicationView>();
  const [role, setRole] = useState('');
  const [note, setNote] = useState('');
  const [decision, setDecision] = useState<Decision>();
  const [intent, setIntent] = useState<'query' | 'save'>('query');
  const action = useRequest();
  const detailId = useId();
  const heading = useRef<HTMLHeadingElement>(null);
  const [feedback, setFeedback] = useState('');
  const busy = action.busy;
  const currentPlatform = !!app && app.identity.provider === enterpriseMode;
  const choices = roles.filter(r => r.id !== 'enterprise-unassigned' && canGrantRole(account?.role, r));
  const revoked = Boolean(role) && (!assign || !choices.some(item => item.id === role));

  const refresh = () => list.run(async () => {
    if (mayList && account) setRows(await mockRequest('listApplications', account.user.id));
  });
  useEffect(() => { if (mayList) void refresh(); }, [mayList]);
  useEffect(() => { if (app?.id) heading.current?.focus(); }, [app?.id]);

  const lookup = (value = id) => action.run(async () => {
    setId(value);
    setFeedback('');
    setIntent('query');
    setApp(undefined);
    setDecision(undefined);
    setRole('');
    setNote('');
    if (mayLookup && account) setApp(await mockRequest('lookupApplication', account.user.id, value));
  });

  const save = () => action.run(async () => {
    setIntent('save');
    if (!account || !app || !decision) return;
    const updated = await mockRequest('reviewApplication', account.user.id, app.id, app.version ?? 1,
      decision, note, decision === 'approved' ? role : '');
    setApp(updated);
    setRows(previous => previous?.map(row => row.id === updated.id ? { ...row, status: updated.status } : row));
    setDecision(undefined);
    setFeedback('已保存 ' + updated.name + ' 的审批结果');
  });
  function close() {
    setApp(undefined);
    setDecision(undefined);
    setFeedback('');
    action.clear();
  }

  const lookupControls = mayLookup ? <form className="review-lookup access-form" role="search" aria-label="按编号精确查询" onSubmit={event => {
    event.preventDefault();
    void lookup();
  }}>
    <label><span className="review-field-label" aria-hidden="true">{mayList ? '按编号精确查询' : '申请编号'}</span>
      <span className="sr-only">申请编号</span><input required value={id} placeholder="完整申请编号（AP-…）"
      disabled={busy} onChange={event => { setId(event.target.value); close(); }} /></label>
    <IconAction kind="search" type="submit" label="查询申请" size="lg" isDisabled={!id.trim() || busy} />
    {action.busy && intent === 'query' && <p className="review-lookup-message" role="status">正在读取申请详情…</p>}
    {Boolean(action.error) && intent === 'query' && <div className="review-lookup-message">
      <RetryNotice error={action.error} onRetry={lookup} />
    </div>}
  </form> : undefined;

  const detail = app && <>
    {feedback && <p className="review-feedback review-success" role="status">{feedback}</p>}
    <ApplicationDetail key={app.id} app={app} />
    {mayReview && app.status === 'pending' && !currentPlatform && <p className="review-feedback">
      此申请所属平台未启用，可查阅申请详情。
    </p>}
    {mayReview && currentPlatform && app.status === 'pending' && !decision && <div className="review-action">
      <h3>处理申请</h3>
      <div className={'access-form' + (assign ? ' review-action-fields' : '')}>
        {assign && <label>初始角色<select value={role} onChange={event => { setRole(event.target.value); action.clear(); }}>
          <option value="">暂不分配角色</option>
          {revoked && <option value={role} disabled>所选角色已不可授予</option>}
          {choices.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
        </select></label>}
        <label>审批备注<textarea rows={2} maxLength={500} value={note} placeholder="选填，申请人可见"
          onChange={event => { setNote(event.target.value); action.clear(); }} /></label>
        <div className="access-actions review-buttons">
          <Action label="拒绝申请" className="review-reject" onClick={() => setDecision('rejected')} />
          <Action label="批准申请" variant="primary" isDisabled={revoked} onClick={() => setDecision('approved')} />
        </div>
      </div>
    </div>}
    {mayReview && currentPlatform && app.status === 'pending' && decision && <div className="review-action review-confirm">
      <h3>确认审批结果</h3>
      <p>{decision === 'approved' ? '批准' : '拒绝'} {app.name} 的开通申请。</p>
      {decision === 'approved' && <p>初始角色为{role ? roles.find(item => item.id === role)?.name : '未分配角色'}。</p>}
      {note && <p>备注　{note}</p>}
      {decision === 'approved' && revoked && <p role="alert">授予范围已变更，请返回修改初始角色。</p>}
      <div className="access-actions review-buttons">
        <Action label="返回修改" isDisabled={busy} onClick={() => { setDecision(undefined); action.clear(); }} />
        <Action label={decision === 'approved' ? '确认批准' : '确认拒绝'} variant="primary"
          className={decision === 'rejected' ? 'review-confirm-reject' : undefined}
          isDisabled={busy || (decision === 'approved' && revoked)} onClick={save} />
      </div>
    </div>}
    {Boolean(action.error) && intent === 'save' && <div className="review-feedback">
      <RetryNotice error={action.error} onRetry={save} />
    </div>}
  </>;

  return (
    <ApplicationList mayList={mayList} uninitialized={!!account && systemAdmin(account.role) && !enterpriseMode} rows={rows} selected={app} mayReview={mayAct} isReading={list.busy}
      detailBusy={busy} error={list.error} refresh={() => void refresh()} open={mayLookup ? value => void lookup(value) : undefined}
      close={close} lookupControls={lookupControls} detail={detail} detailId={detailId} detailHeading={heading} />
  );
}

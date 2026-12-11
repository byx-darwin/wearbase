import { Activity, LayoutGrid, MessageSquareText, ShoppingBag } from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import { Action, Drawer, IconAction } from '../components/ui';
import { RetryNotice } from '../components/RetryNotice';
import { useDirectory } from '../data/store';
import { useWorkspaceDrafts } from '../data/workspaceDrafts';
import type { AppDraft } from '../data/workspaceDrafts';
import { builtinCapabilities } from './appScopes';
import type { BusinessApp, Capability } from './appScopes';
import { mockRequest } from '../mock/client';
import type { Group, Mutation } from './appActions';
import './appWorkspace.css';

type Access = (capability: Capability) => boolean;
interface OpenedAppProps {
  actor: string;
  appId: string;
  appName: string;
  can: Access;
  drafts?: AppDraft;
  updateDraft: (group: Group, value?: string, previous?: string) => void;
}
interface PanelProps {
  actor: string;
  appId: string;
  appName: string;
  can: Access;
  revision: number;
  draft?: string;
  setDraft: (value?: string, previous?: string) => void;
}

export function AppWorkspace() {
  const { account, canApi, catalog } = useDirectory();
  const { appDrafts, setAppDrafts, selectedApp, selectApp } = useWorkspaceDrafts();
  const grants = account?.role.appGrants ?? {};
  const options = catalog.appCatalog.apps.filter(app => Object.hasOwn(grants, app.id));
  const selection = options.find(app => app.id === selectedApp) ?? options[0];
  const allowed = (code: Capability) => Boolean(selection?.capabilityIds.includes(code) && grants[selection.id]?.includes(code) && canApi(code));
  const capabilities = builtinCapabilities.filter(item => allowed(item.id)).map(item => item.id);
  const draftKey = selection?.id;
  const drafts = draftKey ? appDrafts.get(draftKey) : undefined;
  function updateDraft(group: Group, value?: string, previous?: string) {
    if (!draftKey) return;
    if (value !== undefined) selectApp(draftKey);
    setAppDrafts(current => {
      const draft = current.get(draftKey);
      if (previous !== undefined && draft?.[group] !== previous) return current;
      const nextDraft = { ...draft };
      if (value === undefined) delete nextDraft[group];
      else nextDraft[group] = value;
      const next = new Map(current);
      if (Object.keys(nextDraft).length) next.set(draftKey, nextDraft);
      else next.delete(draftKey);
      return next;
    });
  }
  return selection && account && canApi('apps.open') ? <section className="panel app-workspace" aria-label="应用工作区">
    <div className="panel-toolbar app-chooser">
      <label>
        <span className="app-chooser-label"><LayoutGrid size={16} aria-hidden="true" />当前应用</span>
        <select value={selection.id} onChange={event => selectApp(event.target.value)}>
          {options.map(app => <option key={app.id} value={app.id}>{app.name}</option>)}
        </select>
      </label>
      {drafts && <span className="badge amber" role="status">有未保存的修改</span>}
    </div>
    <OpenedApp key={JSON.stringify([account.user.id, selection.id, capabilities])} actor={account.user.id}
      appId={selection.id} appName={selection.name} can={allowed} drafts={drafts} updateDraft={updateDraft} />
  </section> : <section className="panel empty"><h2>暂无可访问的应用</h2></section>;
}

const readWorkspace = (actor: string, appId: string) => mockRequest('openWorkspace', actor, appId);

function OpenedApp({ actor, appId, appName, can, drafts, updateDraft }: OpenedAppProps) {
  const [workspace, setWorkspace] = useState<Awaited<ReturnType<typeof readWorkspace>>>();
  const [error, setError] = useState<unknown>();
  const [attempt, retry] = useState(0);
  const last = useRef<{ attempt: number; request: ReturnType<typeof readWorkspace> } | null>(null);
  useEffect(() => {
    let active = true;
    if (last.current?.attempt !== attempt) last.current = { attempt, request: readWorkspace(actor, appId) };
    last.current.request.then(value => { if (active) { setWorkspace(value); setError(null); } },
      cause => { if (active) setError(cause); });
    return () => { active = false; };
  }, [actor, appId, attempt]);
  if (error) return <div className="panel-feedback"><RetryNotice error={error} onRetry={() => retry(n => n + 1)} /></div>;
  if (!workspace) return <p className="panel-feedback" role="status">正在读取应用权限…</p>;
  const allowed: Access = code => workspace.capabilities.includes(code) && can(code);
  if (!builtinCapabilities.some(item => allowed(item.id))) return <div className="empty">该应用暂无可用业务操作。</div>;
  return <div className="app-panels">{(['messages', 'purchases', 'diagnostics'] as const).map(group => {
    if (!builtinCapabilities.some(cap => cap.id.startsWith(group + '.') && allowed(cap.id))) return null;
    const props: PanelProps = {
      actor, appId, appName, can: allowed, revision: workspace.revisions[group], draft: drafts?.[group],
      setDraft: (value, previous) => updateDraft(group, value, previous),
    };
    if (group === 'messages') return <Messages key={group} {...props} />;
    if (group === 'purchases') return <Purchases key={group} {...props} />;
    return <Diagnostics key={group} {...props} />;
  })}</div>;
}

function useResource<K extends Group>(props: PanelProps, group: K) {
  const { actor, appId, can } = props;
  const read = can((group + '.read') as Capability);
  const [record, setRecord] = useState<BusinessApp[K]>();
  const [revision, setRevision] = useState(props.revision);
  const [error, setError] = useState<unknown>();
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const latestAttempt = useRef<() => Promise<void>>(async () => {});
  const inFlight = useRef(false);

  async function perform(task: () => Promise<void>, onRetry: () => Promise<void> = () => perform(task)): Promise<void> {
    if (inFlight.current) return;
    latestAttempt.current = onRetry;
    inFlight.current = true; setBusy(true); setError(null);
    try { await task(); } catch (err) { setError(err); }
    finally { inFlight.current = false; setBusy(false); }
  }

  const load = () => perform(async () => {
    if (read) {
      const current = await mockRequest('readResource', actor, appId, group) as BusinessApp[K];
      setRecord(current); setRevision(current.version);
    } else {
      // An action-only operator can refresh the optimistic concurrency token.
      const { revisions } = await readWorkspace(actor, appId);
      setRevision(revisions[group]);
    }
  });
  useEffect(() => { if (read) void load(); }, []);
  async function change(operation: Mutation, value = '', onSaved?: () => void) {
    const publishing = operation === 'messages.publish' || operation === 'purchases.publish';
    await perform(async () => {
      const result = await mockRequest('changeResource', actor, appId, operation, value, revision);
      setRevision(result.version); setNotice(result.result);
      onSaved?.();
      if (read) {
        // A limited reread must never retry a completed mutation.
        latestAttempt.current = load;
        const current = await mockRequest('readResource', actor, appId, group) as BusinessApp[K];
        setRecord(current); setRevision(current.version);
      }
    }, publishing ? load : undefined);
  }
  const feedback = <><RetryNotice error={error} onRetry={() => latestAttempt.current()} />
    {Boolean(error) && <IconAction kind="refresh" label="刷新当前记录" onClick={load} isDisabled={busy} />}</>;
  return { record, change, busy, feedback, notice, canReview: !read || record?.version === revision };
}

function AppPanel({ title, icon: Icon, status, children, actions, feedback, notice, busy }: {
  title: string;
  icon: LucideIcon;
  status?: ReactNode;
  children: ReactNode;
  actions: ReactNode;
  feedback: ReactNode;
  notice?: string;
  busy: boolean;
}) {
  return <section className="app-resource" aria-label={title} aria-busy={busy}>
    <header className="app-resource-heading">
      <Icon size={17} aria-hidden="true" />
      <h2>{title}</h2>
      {status}
    </header>
    <div className="app-resource-body">{children}</div>
    <div className="app-resource-footer">
      <div className="actions app-resource-actions" role="group" aria-label={title + '操作'}>{actions}</div>
      <div className="app-resource-feedback">{feedback}{notice && <p role="status">{notice}</p>}</div>
    </div>
  </section>;
}

function WorkspaceStatus({ label, value, tone = '' }: { label: string; value: string; tone?: '' | 'green' | 'amber' }) {
  return <span className={`badge ${tone}`} role="status"><span className="sr-only">{label} </span>
    <i aria-hidden="true" /><span>{value}</span>
  </span>;
}

function submit(event: FormEvent, action: () => Promise<unknown>) { event.preventDefault(); void action(); }

function PublishDraft({ label, appName, content, dirty, disabled, publish }: {
  label: string; appName: string; content?: string; dirty: boolean; disabled: boolean; publish: () => Promise<void>;
}) {
  const [confirm, setConfirm] = useState(false);
  const hint = useId();
  return <>
    <Action label={label} size="md" aria-describedby={dirty ? hint : undefined} isDisabled={disabled || dirty}
      onClick={() => setConfirm(true)} />
    {dirty && <p id={hint} className="app-draft-hint">有未保存的修改，请先保存草稿。</p>}
    {confirm && !disabled && !dirty && <Drawer compact title={'确认' + label} subtitle={`目标应用：${appName}`}
      onClose={() => setConfirm(false)} footer={<>
        <Action label="取消" onClick={() => setConfirm(false)} />
        <Action label={'确认' + label} variant="primary" onClick={() => { setConfirm(false); void publish(); }} />
      </>}>
      <p className="app-publish-preview">{content ?? '将发布该应用已保存的草稿。查看草稿内容需另授读取权限。'}</p>
    </Drawer>}
  </>;
}

function Messages(props: PanelProps) {
  const { can, appName, draft, setDraft } = props;
  const { record, change, busy, feedback, notice, canReview } = useResource(props, 'messages');
  const form = useId();
  const editable = can('messages.edit');
  return <AppPanel title="消息" icon={MessageSquareText} busy={busy} feedback={feedback} notice={notice}
    status={record && <WorkspaceStatus label="投递状态" value={record.delivered ? '已送达' : '投递失败'} tone={record.delivered ? 'green' : 'amber'} />}
    actions={<>
      {editable && <Action type="submit" form={form} label="保存消息草稿" size="md" variant="primary" isDisabled={busy} />}
      {can('messages.publish') && <PublishDraft label="发布消息" appName={appName} content={record?.draft}
        dirty={editable && draft !== undefined} disabled={busy || !canReview}
        publish={() => change('messages.publish')} />}
      {can('messages.retry') && <Action label="重试失败消息" size="md" variant="ghost"
        isDisabled={busy || record?.delivered} onClick={() => void change('messages.retry')} />}
    </>}>
    {record && <dl className="app-message-summary">
      <div><dt>草稿内容</dt><dd>{record.draft}</dd></div>
      <div><dt>已发布内容</dt><dd>{record.published}</dd></div>
    </dl>}
    {editable && <form id={form} onSubmit={event => submit(event, () => change('messages.edit', draft ?? record?.draft ?? '',
      draft === undefined ? undefined : () => setDraft(undefined, draft)))}>
      <label>消息内容<textarea required rows={3} value={draft ?? record?.draft ?? ''} disabled={busy}
        onChange={event => setDraft(event.target.value === record?.draft ? undefined : event.target.value)} maxLength={500} /></label>
    </form>}
  </AppPanel>;
}

function Purchases(props: PanelProps) {
  const { can, appName, draft, setDraft } = props;
  const { record, change, busy, feedback, notice, canReview } = useResource(props, 'purchases');
  const savedPrice = record && (record.draftCents / 100).toFixed(2);
  const price = draft ?? savedPrice ?? '';
  const form = useId();
  const editable = can('purchases.edit');
  return <AppPanel title="内购" icon={ShoppingBag} busy={busy} feedback={feedback} notice={notice}
    actions={<>
      {editable && <Action type="submit" form={form} label="保存内购草稿" size="md" variant="primary" isDisabled={busy} />}
      {can('purchases.publish') && <PublishDraft label="发布内购价格" appName={appName} content={savedPrice && `${savedPrice} 元`}
        dirty={editable && draft !== undefined} disabled={busy || !canReview}
        publish={() => change('purchases.publish')} />}
    </>}>
    {record && <dl className="app-metrics">
      <div><dt>草稿价格</dt><dd>{(record.draftCents / 100).toFixed(2)}<span> 元</span></dd></div>
      <div><dt>已发布价格</dt><dd>{(record.publishedCents / 100).toFixed(2)}<span> 元</span></dd></div>
    </dl>}
    {editable && <form id={form} onSubmit={event => submit(event, () => change('purchases.edit', price,
      draft === undefined ? undefined : () => setDraft(undefined, draft)))}>
      <label>内购价格（元）<input required inputMode="decimal" value={price} disabled={busy}
        onChange={event => setDraft(event.target.value === savedPrice ? undefined : event.target.value)} /></label>
    </form>}
  </AppPanel>;
}

function Diagnostics(props: PanelProps) {
  const { can, draft, setDraft } = props;
  const { record, change, busy, feedback, notice } = useResource(props, 'diagnostics');
  const threshold = draft ?? record?.threshold.toString() ?? '';
  const form = useId();
  const editable = can('diagnostics.configure');
  const lastTest = record?.lastTest;
  return <AppPanel title="运维" icon={Activity} busy={busy} feedback={feedback} notice={notice === lastTest ? undefined : notice}
    status={lastTest && <WorkspaceStatus label="上次测试" value={lastTest}
      tone={lastTest === '测试通过' ? 'green' : lastTest === '测试超出阈值' ? 'amber' : ''} />}
    actions={<>
      {editable && <Action type="submit" form={form} label="保存运维配置" size="md" variant="primary" isDisabled={busy} />}
      {can('diagnostics.test') && <Action label="执行运维测试" size="md" isDisabled={busy} onClick={() => void change('diagnostics.test')} />}
    </>}>
    {record && <dl className="app-metrics">
      <div><dt>采样延迟</dt><dd>{record.sample}<span> 毫秒</span></dd></div>
      <div><dt>告警阈值</dt><dd>{record.threshold}<span> 毫秒</span></dd></div>
    </dl>}
    {editable && <form id={form} onSubmit={event => submit(event, () => change('diagnostics.configure', threshold,
      draft === undefined ? undefined : () => setDraft(undefined, draft)))}>
      <label>演示延迟阈值（毫秒）<input type="number" required min={1} max={60000} value={threshold} disabled={busy}
        onChange={event => setDraft(event.target.value === record?.threshold.toString() ? undefined : event.target.value)} /></label>
    </form>}
  </AppPanel>;
}

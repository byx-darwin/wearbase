import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { Building2, ArrowLeft } from 'lucide-react';
import QRCode from 'qrcode';
import { Link, Navigate, useLocation, useNavigate } from 'react-router-dom';
import { Action, IconAction } from '../components/ui';
import { RetryNotice } from '../components/RetryNotice';
import { useDirectory } from '../data/store';
import { AuthenticatorEnrollment } from '../security/AuthenticatorEnrollment';
import { statusNames } from './model';
import { mockRequest } from '../mock/client';
import type { ApplicationView, applicationDepartments } from './model';
import { enterpriseAccountLabel, enterpriseProviderName } from './identity';
import type { EnterpriseProvider } from './identity';
import { useRequest } from './useRequest';
import { useInitialRead, useOperation } from '../operations/request';
import { deviceReplacementReturnPath, personalProfilePath, workspaceReturnPath } from './returnPath';
import './style.css';

function PublicPage({ title, description, children, showBack = true }: {
  title: string; description?: string; children: ReactNode; showBack?: boolean;
}) {
  useEffect(() => { document.title = title + ' · 管理控制台'; }, [title]);
  return <main className="login-screen"><section className="login-card employee-card">
    <div className="login-brand"><span className="brand-icon"><Building2 size={20} /></span><b>员工工作空间</b></div>
    <h1>{title}</h1>{description && <p>{description}</p>}
    <div className="employee-content">{children}</div>
    {showBack && <Link to="/login" className="employee-back"><ArrowLeft size={14} />返回登录页</Link>}
  </section></main>;
}

function useExpiry(expires?: number) {
  const [, tick] = useState(0);
  useEffect(() => {
    if (!expires || expires < Date.now()) return;
    const timer = window.setTimeout(() => tick(count => count + 1), expires - Date.now() + 10);
    return () => window.clearTimeout(timer);
  }, [expires]);
}

function IdentityExpired({ message = '员工身份凭据已失效，请重新发起企业登录。' }: { message?: string }) {
  return <PublicPage title="重新核验企业身份"><p role="alert">{message}</p><Link to="/enterprise">重新发起企业登录</Link></PublicPage>;
}

export function EnterpriseStart() {
  const { enterpriseMode } = useDirectory();
  const { search } = useLocation();
  const scan = new URLSearchParams(search).get('scan');
  if (!enterpriseMode) return <PublicPage title="企业员工登录">
    <p role="status">企业登录尚未初始化</p><p>系统管理员初始化企业登录后，员工即可使用对应平台。</p>
  </PublicPage>;
  return scan ? <EnterpriseScan key={scan} state={scan} /> : <EnterpriseQr provider={enterpriseMode} key={enterpriseMode} />;
}

function EnterpriseQr({ provider }: { provider: EnterpriseProvider }) {
  const location = useLocation();
  const { catalog } = useDirectory();
  const from = workspaceReturnPath(location.state?.from, catalog);
  const [qr, setQr] = useState<{ image: string; target: string }>();
  const action = useRequest();
  const start = () => action.run(async () => {
    setQr(undefined);
    const state = await mockRequest('startRequest', from);
    const target = '/enterprise?' + new URLSearchParams({ scan: state });
    const image = await QRCode.toDataURL(new URL(target, window.location.origin).href, { width: 224, margin: 2 });
    setQr({ image, target });
  });
  useInitialRead(() => { void start(); });
  const platform = enterpriseProviderName(provider);
  const replacing = from === deviceReplacementReturnPath(catalog);
  return <PublicPage title={platform + '扫码登录'} showBack={false}>
    <div className="enterprise-qr">
      {qr ? <img src={qr.image} width={224} height={224} alt={platform + '登录二维码'} /> :
        <div className="enterprise-qr-placeholder" role="status">{action.error ? '二维码加载失败' : '正在生成二维码…'}</div>}
      <p>{replacing ? '请用当前账号扫码，再通过原设备验证登录。' : '使用已加入本公司的' + platform + '账号登录。'}</p>
      <div className="enterprise-qr-actions">
        {qr && <Link to={qr.target} state={{ from }}>模拟扫码</Link>}
        <IconAction kind="refresh" label="刷新二维码" isDisabled={action.busy} onClick={() => void start()} />
      </div>
      <RetryNotice error={action.error} onRetry={start} />
    </div>
    {replacing ? <Link to={personalProfilePath(catalog)} className="employee-back">返回个人详情</Link>
      : <Link to="/login?mode=demo" state={{ from: location.state?.from }} className="employee-back">演示账号登录</Link>}
  </PublicPage>;
}

function EnterpriseScan({ state }: { state: string }) {
  const { employees, enterpriseMode } = useDirectory();
  const location = useLocation();
  const [subject, select] = useState(employees[0]?.subject ?? '');
  const action = useRequest();
  const navigate = useNavigate();
  if (!enterpriseMode) return <IdentityExpired />;
  const confirm = () => action.run(async () => {
    await mockRequest('authorizeEmployee', state, subject);
    navigate('/login/callback?' + new URLSearchParams({ state }), { replace: true, state: location.state });
  });
  return <PublicPage title={enterpriseProviderName(enterpriseMode) + '模拟扫码授权'} showBack={false}>
    <form onSubmit={event => { event.preventDefault(); void confirm(); }}>
      <fieldset className="identity-options enterprise-employees" disabled={action.busy}><legend>模拟扫码账号</legend>
        {employees.map(employee => <label key={employee.subject} className={'identity' + (employee.subject === subject ? ' selected' : '')}>
          <span><b>{employee.name}</b><small>{employee.department} · {employee.subject}</small></span>
          <input type="radio" name="employee" checked={employee.subject === subject} onChange={() => select(employee.subject)} />
        </label>)}
        <label className={'identity' + (subject === 'external-visitor' ? ' selected' : '')}>
          <span><b>非本公司员工</b><small>外部组织账号</small></span>
          <input type="radio" name="employee" checked={subject === 'external-visitor'} onChange={() => select('external-visitor')} />
        </label>
      </fieldset>
      <Action type="submit" label="确认企业身份" variant="primary" isDisabled={action.busy || !subject} />
    </form>
    <RetryNotice error={action.error} onRetry={confirm} />
    <Link to="/enterprise" state={{ from: location.state?.from }} className="employee-back">重新扫码</Link>
  </PublicPage>;
}

export function EnterpriseCallback() {
  const location = useLocation();
  const { search } = location;
  const state = new URLSearchParams(search).get('state');
  const navigate = useNavigate();
  const [error, setError] = useState<unknown>();
  const [attempt, setAttempt] = useState(0);
  const last = useRef<{ state: string | null; attempt: number; exchange: Promise<string> } | null>(null);
  useEffect(() => {
    let active = true;
    if (!last.current || last.current.state !== state || last.current.attempt !== attempt) {
      last.current = { state, attempt, exchange: mockRequest('acceptCallback', state) };
    }
    last.current.exchange.then(path => { if (active) navigate(path, { replace: true }); },
      err => { if (active) setError(err); });
    return () => { active = false; };
  }, [state, attempt, navigate]);
  return <PublicPage title="企业登录回调">
    {!error && <p role="status">正在核验企业授权…</p>}
    <RetryNotice error={error} onRetry={() => { setError(undefined); setAttempt(n => n + 1); }} />
    {Boolean(error) && <Link to="/enterprise" state={location.state}>重新发起企业登录</Link>}
  </PublicPage>;
}

function useEmployee() {
  const { identity } = useDirectory();
  useExpiry(identity?.expires);
  return identity && identity.expires > Date.now() ? identity.employee : undefined;
}

export function ApplyPage() {
  const employee = useEmployee();
  if (!employee) return <IdentityExpired />;
  return <ApplicationForm key={enterpriseAccountLabel(employee)} employee={employee} />;
}

function ApplicationForm({ employee }: { employee: NonNullable<ReturnType<typeof useEmployee>> }) {
  const [name, setName] = useState(employee.name);
  const [reason, setReason] = useState('');
  const [departments, setDepartments] = useState<ReturnType<typeof applicationDepartments>['departments']>();
  const [departmentId, setDepartmentId] = useState<string | null>(null);
  const catalog = useOperation();
  const action = useRequest();
  const navigate = useNavigate();
  const loadDepartments = () => catalog.run(() => mockRequest('applicationDepartments'), result => {
    setDepartments(result.departments);
    setDepartmentId(previous => result.departments.some(item => item.id === previous) ? previous : result.suggestedId);
  });
  useInitialRead(() => void loadDepartments());
  const submit = () => action.run(async () => {
    await mockRequest('submitApplication', name, reason, departmentId); navigate('/access/status', { replace: true });
  });
  return <PublicPage title="申请开通工作空间" description={enterpriseAccountLabel(employee)}>
    <dl className="enterprise-application-identity"><dt>平台部门</dt><dd>{employee.department || '未提供'}</dd></dl>
    <form className="access-form" onSubmit={e => { e.preventDefault(); if (departments && !catalog.pending) void submit(); }}>
      <label>申请人姓名<input required maxLength={60} value={name} onChange={e => setName(e.target.value)} /></label>
      <label>所属部门<select value={departmentId ?? ''} disabled={!departments || catalog.pending || action.busy}
        onChange={e => setDepartmentId(e.target.value || null)}>
        <option value="">{departments ? '暂不选择' : catalog.error ? '部门读取失败' : '正在读取部门…'}</option>
        {departments?.map(item => <option key={item.id} value={item.id}>{item.path}</option>)}
      </select></label>
      {catalog.notice}
      <label>申请说明<textarea required rows={3} maxLength={500} value={reason} onChange={e => setReason(e.target.value)} placeholder="说明所需权限和用途" /></label>
      {Boolean(catalog.error || action.error) && <IconAction kind="refresh" label="重新加载部门"
        isDisabled={catalog.pending || action.busy} onClick={() => void loadDepartments()} />}
      <Action type="submit" label="提交开通申请" variant="primary" isDisabled={!departments || catalog.pending || action.busy} />
    </form>
    <RetryNotice error={action.error} onRetry={submit} /><Link to="/access/status">查看本人进度</Link>
  </PublicPage>;
}

function RecordDetails({ app }: { app: ApplicationView }) {
  const [copied, setCopied] = useState('');
  return <div className="access-details">
    <div><span>申请编号</span><b data-testid="application-id">{app.id}</b><IconAction kind="copy" label="复制申请编号"
      onClick={async () => { try { await navigator.clipboard.writeText(app.id); setCopied('已复制'); }
        catch { setCopied('请选中编号手动复制'); } }} /></div>
    {copied && <small role="status">{copied}</small>}
    <div><span>审批进度</span><b className={'access-status ' + app.status}>{statusNames[app.status]}</b></div>
    <div><span>申请人</span><b>{app.name}</b></div>
    <div><span>部门</span><b>{app.department || '未提供'}</b></div>
    <div><span>企业平台</span><b>{enterpriseProviderName(app.identity.provider)}</b></div>
    <div><span>平台用户 ID</span><b>{app.identity.subject}</b></div>
    <div><span>申请说明</span><b>{app.reason}</b></div>
    <div><span>提交时间</span><b>{new Date(app.submittedAt).toLocaleString('zh-CN')}</b></div>
    {app.note && <div><span>审批备注</span><b>{app.note}</b></div>}
    {app.reviewedAt && <div><span>审批时间</span><b>{new Date(app.reviewedAt).toLocaleString('zh-CN')}</b></div>}
  </div>;
}

export function StatusPage() {
  const employee = useEmployee();
  const [app, setApp] = useState<ApplicationView | null | undefined>();
  const { search } = useLocation();
  const [lookupId, setLookupId] = useState(new URLSearchParams(search).get('id') ?? '');
  const action = useRequest();
  const [intent, setIntent] = useState<'query' | 'login'>('query');
  const navigate = useNavigate();
  const refresh = () => action.run(async () => { setIntent('query'); setApp(await mockRequest('queryStatus', lookupId)); });
  const login = () => action.run(async () => { setIntent('login'); navigate(await mockRequest('continueLogin')); });
  useEffect(() => { if (employee) void refresh(); }, [employee?.subject, employee?.provider, employee?.organizationId]);
  if (!employee) return <IdentityExpired />;
  return <PublicPage title="本人申请进度" description={enterpriseAccountLabel(employee)}>
    <form className="access-form access-progress-form" onSubmit={e => { e.preventDefault(); void refresh(); }}>
      <label>申请编号（选填）<input value={lookupId} placeholder="留空查看本人申请" disabled={action.busy}
        onChange={e => { setLookupId(e.target.value); setApp(undefined); }} /></label>
      <IconAction kind={lookupId.trim() ? 'search' : 'refresh'} type="submit"
        label={lookupId.trim() ? '按编号查询进度' : '刷新进度'} size="lg" isDisabled={action.busy} />
    </form>
    {app && <RecordDetails app={app} />}
    {app?.status === 'rejected' && <p>可查看审批备注，或联系企业管理员核对申请信息。</p>}
    {app === null && <><h2>{lookupId.trim() ? '未找到匹配的本人申请' : '暂无开通申请'}</h2><Link to="/access/apply">申请开通工作空间</Link></>}
    <RetryNotice error={action.error} onRetry={intent === 'query' ? refresh : login} />
    <div className="access-actions">{app?.status === 'approved' && <Action label="继续企业登录" variant="primary" isDisabled={action.busy} onClick={login} />}</div>
  </PublicPage>;
}

export function TotpPage() {
  const { pathname } = useLocation();
  const setup = pathname.endsWith('/setup');
  const employee = useEmployee();
  const [code, setCode] = useState('');
  const action = useRequest();
  const navigate = useNavigate();
  const { catalog } = useDirectory();
  const [challenge, setChallenge] = useState<{ expires: number; secret?: string }>();
  const [problem, setProblem] = useState<string>();
  useEffect(() => {
    let active = true;
    mockRequest('loginChallenge').then(value => { if (active) setChallenge(value); },
      error => { if (active) setProblem(error instanceof Error ? error.message : String(error)); });
    return () => { active = false; };
  }, []);
  useExpiry(challenge?.expires);
  const secret = challenge?.secret;
  if (employee && !challenge && !problem) return <PublicPage title="正在读取登录验证"><p role="status">正在读取登录验证…</p></PublicPage>;
  if (!challenge || !employee || challenge.expires <= Date.now()) return <IdentityExpired message={problem} />;
  if (setup !== Boolean(secret)) return <Navigate replace to={secret ? '/security/totp/setup' : '/security/totp/verify'} />;
  const verify = () => action.run(async () => {
    const from = workspaceReturnPath(await mockRequest('completeLogin', code, setup), catalog);
    navigate('/login', { replace: true, state: { from } });
  });
  return <PublicPage title={setup ? '绑定身份验证器' : '登录设备验证'} description={enterpriseAccountLabel(employee)}>
    {secret && <AuthenticatorEnrollment secret={secret} account={enterpriseAccountLabel(employee)} qrLabel="验证器绑定二维码" />}
    {!setup && <p>输入身份验证器当前显示的 6 位动态码。</p>}
    <form className="access-form" onSubmit={e => { e.preventDefault(); void verify(); }}>
      <label>6 位动态码<input required inputMode="numeric" pattern="[0-9]{6}" autoComplete="one-time-code" maxLength={6}
        value={code} onChange={e => setCode(e.target.value)} /></label>
      <Action type="submit" label={setup ? '绑定并登录' : '验证并登录'} variant="primary" isDisabled={action.busy || !/^\d{6}$/.test(code)} />
    </form><RetryNotice error={action.error} onRetry={verify} />
    {!setup && <p>原设备无法使用时，请联系企业管理员。</p>}
  </PublicPage>;
}

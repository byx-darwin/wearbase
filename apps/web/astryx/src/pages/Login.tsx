import { useEffect, useState } from 'react';
import { ArrowRight, LayoutGrid, LockKeyhole } from 'lucide-react';
import { TextInput } from '@astryxdesign/core/TextInput';
import { Link, Navigate, useLocation } from 'react-router-dom';
import { Action, Avatar } from '../components/ui';
import { useDirectory } from '../data/store';
import { enterpriseProviderName, enterpriseSetupPath } from '../access/identity';
import { workspaceReturnPath } from '../access/returnPath';
import { firstPage } from '../navigation';

export function Login() {
  const { candidates, account, login, can, canApi, catalog, enterpriseMode } = useDirectory();
  const [selected, setSelected] = useState(candidates[0]?.user.id ?? '');
  const [code, setCode] = useState('');
  const [error, setError] = useState('');
  const [pending, setPending] = useState(false);
  const { state, search } = useLocation();
  useEffect(() => { document.title = '登录 · 管理控制台'; }, []);
  const from = state?.from === enterpriseSetupPath ? enterpriseSetupPath : workspaceReturnPath(state?.from, catalog);
  if (account) {
    const requested = from && (from.split(/[?#]/)[0] !== '/' || (can('dashboard.read') && canApi('dashboard.read')));
    return <Navigate replace to={requested ? from : firstPage(catalog, can, canApi) ?? '/'} />;
  }

  if (enterpriseMode && new URLSearchParams(search).get('mode') !== 'demo') {
    return <Navigate to="/enterprise" replace state={{ from }} />;
  }

  const verifyDevice = candidates.some(candidate => candidate.user.id === selected && candidate.deviceBound);
  return <main className="login-screen"><div className="login-card">
    <div className="login-brand"><span className="brand-icon"><LayoutGrid size={21} /></span><b>管理控制台</b></div>
    <h1>登录管理控制台</h1>
    <p>选择演示身份进入默认工作空间。</p>
    <form onSubmit={async event => {
      event.preventDefault();
      if (pending || !selected || (verifyDevice && code.length !== 6)) return;
      setPending(true);
      setError('');
      try { await login(selected, verifyDevice ? code : undefined); }
      catch (cause) { setError(cause instanceof Error ? cause.message : '登录失败，请重试。'); }
      finally { setPending(false); }
    }}>
      <fieldset className="identity-options"><legend>演示身份</legend>
        {candidates.map(({ user, roleName }) => <label key={user.id} className={selected === user.id ? 'identity selected' : 'identity'}>
          <Avatar name={user.name} tone={user.tone} />
          <span><b>{roleName}</b><small>{user.name} · 用户 ID {user.id}</small></span>
          <input type="radio" name="identity" checked={selected === user.id} disabled={pending} onChange={() => {
            setSelected(user.id);
            setCode('');
            setError('');
          }} />
        </label>)}
      </fieldset>
      {verifyDevice && <div className="login-device-code">
        <TextInput label="登录动态码" inputMode="numeric" autoComplete="one-time-code" isRequired
          value={code} onChange={value => setCode(value.replace(/\D/g, '').slice(0, 6))} isDisabled={pending} width="100%" />
      </div>}
      {error && <p role="alert" className="form-error">{error}</p>}
      <Action label="进入工作空间" variant="primary" type="submit" icon={<ArrowRight size={16} />}
        isDisabled={pending || !selected || (verifyDevice && code.length !== 6)} />
    </form>
    <Link to="/enterprise" state={{ from }} className="login-note text-button">{enterpriseMode ? enterpriseProviderName(enterpriseMode) + '员工登录' : '企业员工登录'}</Link>
    <small className="login-note"><LockKeyhole size={14} />演示数据保存在当前浏览器</small>
  </div></main>;
}

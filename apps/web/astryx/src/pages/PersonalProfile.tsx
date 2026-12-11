import { TextInput } from '@astryxdesign/core/TextInput';
import { useState } from 'react';
import { Action, Avatar, IconAction, PanelActions, StatusBadge } from '../components/ui';
import { enterpriseAccountLabel, enterpriseProviderName } from '../access/identity';
import { formatLastSeen } from '../data/model';
import { mockRequest } from '../mock/client';
import { useInitialRead, useOperation } from '../operations/request';
import type { readPersonalProfile } from '../mock/operations';
import { ProfileDevice } from './ProfileDevice';
import './profile.css';

type Profile = ReturnType<typeof readPersonalProfile>;

export function PersonalProfile() {
  const [profile, setProfile] = useState<Profile>();
  const request = useOperation();
  const load = () => request.run(() => mockRequest('readPersonalProfile'), setProfile);
  useInitialRead(() => void load());

  return <div className="profile-sections">
    <ProfileDetails profile={profile} request={request} load={load} />
    {profile && <>
      <ProfileDevice device={profile.device} enterprise={Boolean(profile.user.enterprise)}
        accountLabel={profile.user.enterprise ? enterpriseAccountLabel(profile.user.enterprise) : profile.user.name}
        onFinished={saved => setProfile(previous => previous && ({
          ...previous, device: { bound: saved || previous.device.bound, canReplace: false },
        }))} />
      <ProfileEmail email={profile.email} request={request}
        onConfirmed={email => setProfile({ ...profile, email })} />
    </>}
  </div>;
}

function ProfileDetails({ profile, request, load }: {
  profile?: Profile;
  request: ReturnType<typeof useOperation>;
  load: () => Promise<void>;
}) {
  const user = profile?.user;
  const enterprise = user?.enterprise;
  return <section className="panel personal-profile" aria-label="账号资料">
    <header className="profile-heading">
      {user && <>
        <Avatar name={user.name} tone={user.tone} />
        <div className="profile-identity"><h2>{user.name}</h2><p>{profile?.roleName}</p></div>
        <StatusBadge status={user.status} />
      </>}
      <PanelActions>
        <IconAction kind="refresh" label="刷新资料" isDisabled={request.pending} onClick={() => void load()} />
      </PanelActions>
    </header>
    <div className="panel-feedback">
      {request.notice}
      {request.pending && !profile && <p role="status">正在读取个人资料…</p>}
    </div>
    {user && <dl className="profile-facts">
      <div><dt>用户 ID</dt><dd>{user.id}</dd></div>
      <div><dt>部门</dt><dd>{user.department || '未提供'}</dd></div>
      <div><dt>最近登录</dt><dd>{formatLastSeen(user.lastSeen)}</dd></div>
      <div><dt>登录身份</dt><dd>{enterprise ? enterpriseProviderName(enterprise.provider) : '本地账号'}</dd></div>
      {enterprise && <>
        <div><dt>组织 ID</dt><dd>{enterprise.organizationId}</dd></div>
        <div><dt>平台用户 ID</dt><dd>{enterprise.subject}</dd></div>
      </>}
    </dl>}
  </section>;
}

function ProfileEmail({ email, request, onConfirmed }: {
  email: string | null;
  request: ReturnType<typeof useOperation>;
  onConfirmed: (email: string) => void;
}) {
  const [address, setAddress] = useState<string | null>(null);
  const [demoCode, setDemoCode] = useState<string>();
  const [code, setCode] = useState('');

  function editAddress(value: string | null) {
    request.clear();
    setAddress(value);
    setDemoCode(undefined);
    setCode('');
  }

  function sendCode() {
    if (address === null) return;
    void request.run(() => mockRequest('sendProfileEmailCode', address), result => {
      setDemoCode(result.demoCode);
      setCode('');
    });
  }

  function submit() {
    if (address === null) return;
    if (!demoCode) {
      sendCode();
      return;
    }
    void request.run(() => mockRequest('confirmProfileEmail', address, code), result => {
      onConfirmed(result.email);
      editAddress(null);
    });
  }

  return <section className="panel personal-profile profile-email" aria-labelledby="profile-email-title">
    <header className="profile-email-heading">
      <div>
        <h2 id="profile-email-title">邮箱绑定</h2>
        <p aria-live="polite">{email ?? '未绑定'}</p>
      </div>
      {address === null && <Action size="sm" label={email ? '更改邮箱' : '绑定邮箱'}
        isDisabled={request.pending} onClick={() => editAddress('')} />}
    </header>
    {address !== null && <form className="profile-email-form" onSubmit={event => { event.preventDefault(); submit(); }}>
      <TextInput label="新邮箱地址" type="email" autoComplete="email" isRequired hasAutoFocus
        value={address} onChange={editAddress} isDisabled={request.pending} width="100%" />
      {demoCode && <>
        <p role="status" className="profile-demo-code">模拟邮件验证码 <code aria-label="演示验证码">{demoCode}</code>，5 分钟内有效。</p>
        <TextInput label="邮箱验证码" inputMode="numeric" autoComplete="one-time-code"
          value={code} onChange={value => setCode(value.replace(/\D/g, '').slice(0, 6))} isDisabled={request.pending}
          isRequired hasAutoFocus width="100%" />
      </>}
      <div className="actions">
        <Action size="sm" type="submit" variant="primary" isDisabled={request.pending || (!!demoCode && code.length !== 6)}
          label={demoCode ? (email ? '确认更改' : '确认绑定') : '发送验证码'} />
        {demoCode && <Action size="sm" type="button" isDisabled={request.pending} label="重新发送" onClick={sendCode} />}
        <Action size="sm" type="button" label="取消" isDisabled={request.pending} onClick={() => editAddress(null)} />
      </div>
    </form>}
  </section>;
}

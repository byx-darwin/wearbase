import { TextInput } from '@astryxdesign/core/TextInput';
import { useId, useState } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { deviceReplacementReturnPath, personalProfilePath } from '../access/returnPath';
import { Action } from '../components/ui';
import { useDirectory } from '../data/store';
import { mockRequest } from '../mock/client';
import { useInitialRead, useOperation } from '../operations/request';
import { AuthenticatorEnrollment } from '../security/AuthenticatorEnrollment';

export function ProfileDevice({ device, enterprise, accountLabel, onFinished }: {
  device: { bound: boolean; canReplace: boolean };
  enterprise: boolean;
  accountLabel: string;
  onFinished: (saved: boolean) => void;
}) {
  const { catalog } = useDirectory();
  const navigate = useNavigate();
  const { pathname, search } = useLocation();
  const [notice, setNotice] = useState('');
  const [localEditing, setLocalEditing] = useState(false);
  const replacementHint = useId();
  const returnTo = deviceReplacementReturnPath(catalog);
  const continuation = enterprise && pathname + search === returnTo;
  const editing = enterprise ? device.bound && device.canReplace && continuation : localEditing;

  function finish(saved: boolean) {
    setNotice(saved ? device.bound ? '登录验证器已更换。' : '登录验证器已绑定。' : '');
    setLocalEditing(false);
    onFinished(saved);
    if (continuation) navigate(personalProfilePath(catalog), { replace: true });
  }

  return <section className="panel personal-profile profile-device" aria-labelledby="profile-device-title">
    <header className="profile-device-heading">
      <div>
        <h2 id="profile-device-title">登录验证器</h2>
        <p>{device.bound ? '已绑定' : enterprise ? '首次企业登录时绑定' : '未绑定'}</p>
        {device.bound && !editing && <p id={replacementHint}>{enterprise
          ? '更换时需重新扫码，并使用原设备的动态码验证。'
          : '下次登录和重新绑定时需输入验证器动态码。'}</p>}
      </div>
      {enterprise && device.bound && !editing && <Link className="text-button" to="/enterprise" state={{ from: returnTo }} aria-describedby={replacementHint}
        onClick={() => setNotice('')}>更换设备</Link>}
      {!enterprise && !editing && <Action size="sm" label={device.bound ? '重新绑定' : '绑定验证器'}
        aria-describedby={device.bound ? replacementHint : undefined} onClick={() => { setNotice(''); setLocalEditing(true); }} />}
    </header>
    {notice && <p className="profile-device-notice" role="status">{notice}</p>}
    {continuation && !editing && <p className="profile-device-notice">请重新验证登录以更换设备。</p>}
    {editing && <DeviceEnrollment accountLabel={accountLabel} bound={device.bound}
      verifyOriginal={!enterprise && device.bound} onFinished={finish} />}
  </section>;
}

function DeviceEnrollment({ accountLabel, bound, verifyOriginal, onFinished }: {
  accountLabel: string; bound: boolean; verifyOriginal: boolean; onFinished: (saved: boolean) => void;
}) {
  const [secret, setSecret] = useState('');
  const [code, setCode] = useState('');
  const [originalCode, setOriginalCode] = useState('');
  const request = useOperation();
  useInitialRead(() => {
    if (!verifyOriginal) start();
  });

  function start(original?: string) {
    void request.run(() => original === undefined
      ? mockRequest('startAuthenticatorReplacement')
      : mockRequest('startAuthenticatorReplacement', original), result => {
      setSecret(result.secret);
      setOriginalCode('');
    });
  }

  function submit() {
    if (secret && code.length === 6) {
      void request.run(() => mockRequest('confirmAuthenticatorReplacement', code), () => onFinished(true));
    } else if (!secret && verifyOriginal && originalCode.length === 6) start(originalCode);
  }

  function cancel() {
    void request.run(() => mockRequest('cancelAuthenticatorReplacement'), () => onFinished(false));
  }

  return <form className="profile-device-form" onSubmit={event => { event.preventDefault(); submit(); }}>
    {!secret && verifyOriginal && <TextInput label="原设备动态码" inputMode="numeric" autoComplete="one-time-code" isRequired
      value={originalCode} onChange={value => setOriginalCode(value.replace(/\D/g, '').slice(0, 6))}
      isDisabled={request.pending} width="100%" />}
    {!secret && !verifyOriginal && request.pending && <p role="status">正在生成新设备二维码…</p>}
    {secret && <>
      <AuthenticatorEnrollment secret={secret} account={accountLabel} qrLabel="新设备绑定二维码" secretLabel="新设备密钥" />
      <TextInput label="新设备动态码" inputMode="numeric" autoComplete="one-time-code" isRequired
        value={code} onChange={value => setCode(value.replace(/\D/g, '').slice(0, 6))} isDisabled={request.pending} width="100%" />
    </>}
    {request.notice}
    <div className="actions">
      {secret && <Action type="submit" label={bound ? '确认更换' : '确认绑定'} size="sm" variant="primary" isDisabled={request.pending || code.length !== 6} />}
      {!secret && verifyOriginal && <Action type="submit" label="验证原设备" size="sm" variant="primary"
        isDisabled={request.pending || originalCode.length !== 6} />}
      <Action type="button" label="取消" size="sm" isDisabled={request.pending} onClick={cancel} />
    </div>
  </form>;
}

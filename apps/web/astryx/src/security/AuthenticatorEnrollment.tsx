import { useEffect, useState } from 'react';
import QRCode from 'qrcode';
import { enrollmentUri } from './totp';
import './enrollment.css';

export function AuthenticatorEnrollment({ secret, account, qrLabel, secretLabel }: {
  secret: string;
  account: string;
  qrLabel: string;
  secretLabel?: string;
}) {
  const [image, setImage] = useState('');
  useEffect(() => {
    let active = true;
    setImage('');
    QRCode.toDataURL(enrollmentUri(secret, account), { width: 192, margin: 3 }).then(
      url => { if (active) setImage(url); },
      () => { /* The manually entered key remains available. */ },
    );
    return () => { active = false; };
  }, [secret, account]);

  return <div className="authenticator-enrollment">
    <p>使用身份验证器扫描二维码，或手动添加以下密钥。</p>
    {image && <img src={image} width={192} height={192} alt={qrLabel} />}
    <code aria-label={secretLabel} data-testid="setup-secret">{secret}</code>
  </div>;
}

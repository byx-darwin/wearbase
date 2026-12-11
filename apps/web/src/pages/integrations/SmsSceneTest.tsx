import { useEffect, useState, type FormEvent } from "react";
import { ApiError } from "../../api/errors";
import { integrationApi } from "../../api/integrations";
import { useRateLimit } from "../../auth/ratelimit";
import { Alert } from "../../components/Alert";
import { Button } from "../../components/Button";
import { Field } from "../../components/Field";
import type { StartSmsSceneTestResponse } from "../../generated";
import { OperationDrawer } from "./OperationDrawer";
import { IntegrationError } from "./ResultLookup";

const shortTime = new Intl.DateTimeFormat("zh-CN", { hour: "2-digit", minute: "2-digit", second: "2-digit" });

export function SmsSceneTest({ id, name, close }: { id: string; name: string; close: () => void }) {
  const { blocked } = useRateLimit();
  const [phone, setPhone] = useState("");
  const [code, setCode] = useState("");
  const [challenge, setChallenge] = useState<StartSmsSceneTestResponse>();
  const [busy, setBusy] = useState(false);
  const [verified, setVerified] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [now, setNow] = useState(Date.now);
  const target = /^(?:\+86)?(1[0-9]{10})$/.exec(phone.trim())?.[1];
  const resend = challenge ? Math.max(0, Math.ceil((Date.parse(challenge.resendAt) - now) / 1000)) : 0;
  const expired = (error instanceof ApiError && error.isChallengeExpired()) ||
    (challenge !== undefined && Date.parse(challenge.expiresAt) <= now);
  const resending = resend > 0;

  useEffect(() => {
    if (!challenge || (expired && !resending)) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [challenge, expired, resending]);

  async function send(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!target || blocked || busy || resend) return;
    setBusy(true);
    setVerified(false);
    setError(null);
    setCode("");
    setChallenge(undefined);
    try {
      const reply = await integrationApi.startSmsSceneTest({ sceneId: id, target: `+86${target}` });
      setNow(Date.now());
      setChallenge(reply);
    } catch (failure) {
      setError(failure);
    } finally {
      setBusy(false);
    }
  }

  async function verify(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (blocked || busy || expired || !challenge || !/^\d{6}$/.test(code)) return;
    setBusy(true);
    setError(null);
    try {
      await integrationApi.verifySmsSceneTest({ sceneId: id, challengeId: challenge.challengeId, code });
      setVerified(true);
    } catch (failure) {
      setError(failure);
    } finally {
      setCode("");
      setBusy(false);
    }
  }

  const invalidCode = error instanceof ApiError && error.fieldErrors().some((field) => field.field === "code");

  return (
    <OperationDrawer className="wearbase-config-drawer" title="验证码场景测试" subtitle={`${name} · 本地模拟通道`}
      busy={busy} onClose={close}>
      <form onSubmit={(event) => void send(event)} aria-label="发送测试验证码">
        <Field label="测试手机号" htmlFor="sms-scene-test-phone" hint="使用本地模拟通道白名单中的中国大陆号码。">
          <input id="sms-scene-test-phone" className="input" type="tel" autoComplete="off" maxLength={14}
            value={phone} disabled={busy} onChange={(event) => {
              setPhone(event.target.value);
              setChallenge(undefined);
              setCode("");
              setVerified(false);
              setError(null);
            }} />
        </Field>
        <Button type="submit" loading={busy} disabled={blocked || !target || resend > 0}>发送测试验证码</Button>
        {resend > 0 ? <p>重发间隔还有 {resend} 秒。</p> : null}
      </form>
      {verified ? <Alert kind="success">验证码校验通过。</Alert> : null}
      {invalidCode ? <Alert kind="error">验证码错误，请核对后重新输入。</Alert> :
        expired ? null : <IntegrationError error={error} />}
      {challenge && !verified ? (
        <form onSubmit={(event) => void verify(event)} aria-label="校验测试验证码">
          <p>有效期至 <time dateTime={challenge.expiresAt}>{shortTime.format(new Date(challenge.expiresAt))}</time></p>
          {expired ? <Alert kind="warning">验证码已失效，请重新发送。</Alert> : null}
          <Field label="验证码" htmlFor="sms-scene-test-code" required>
            <input id="sms-scene-test-code" className="input" inputMode="numeric" autoComplete="one-time-code" maxLength={6}
              value={code} onChange={(event) => setCode(event.target.value)} disabled={busy || expired} required />
          </Field>
          <Button type="submit" loading={busy} disabled={blocked || expired || !/^\d{6}$/.test(code)}>校验验证码</Button>
        </form>
      ) : null}
    </OperationDrawer>
  );
}

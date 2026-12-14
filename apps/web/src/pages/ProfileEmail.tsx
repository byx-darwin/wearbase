import { useEffect, useRef, useState, type FormEvent } from "react";
import { api } from "../api";
import { ApiError } from "../api/errors";
import { useRateLimit } from "../auth/ratelimit";
import { Button } from "../components/Button";
import { Field } from "../components/Field";
import { isValidTotpCode, normalizeTotpInput } from "../lib/totp";

export function ProfileEmail() {
  const [email, setEmail] = useState<string | null>();
  const [address, setAddress] = useState<string | null>(null);
  const [challenge, setChallenge] = useState("");
  const [code, setCode] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(true);
  const [sendAfter, setSendAfter] = useState(0);
  const [waitSeconds, setWaitSeconds] = useState(0);
  const loading = useRef(false);
  const writing = useRef(false);
  const { blocked } = useRateLimit();

  async function read(manual: boolean) {
    setBusy(true);
    setError("");
    try {
      const profile = await api.getProfileEmail(manual);
      setEmail(profile.email ?? null);
    } catch (err) {
      setError(err instanceof ApiError ? err.userMessage() : "无法读取邮箱，请重试。");
    } finally {
      setBusy(false);
    }
  }

  useEffect(() => {
    if (loading.current) return;
    loading.current = true;
    void read(false);
  }, []);

  useEffect(() => {
    if (sendAfter === 0) return;
    const tick = () => {
      const pending = Math.max(0, Math.ceil((sendAfter - Date.now()) / 1_000));
      setWaitSeconds(pending);
      if (pending === 0) setSendAfter(0);
    };
    tick();
    const timer = window.setInterval(tick, 1_000);
    return () => window.clearInterval(timer);
  }, [sendAfter]);

  function edit(value: string | null) {
    setAddress(value);
    setChallenge("");
    setCode("");
    setError("");
    setNotice("");
  }

  async function write(action: () => Promise<void>, fallback: string) {
    if (writing.current) return;
    writing.current = true;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await action();
    } catch (err) {
      if (err instanceof ApiError && err.isChallengeExpired()) {
        setChallenge("");
        setCode("");
        setError("验证码已失效，请重新发送。");
      } else {
        setError(err instanceof ApiError ? emailErrorMessage(err) : fallback);
      }
    } finally {
      writing.current = false;
      setBusy(false);
    }
  }

  function send() {
    if (address === null || waitSeconds > 0) return;
    void write(async () => {
      try {
        const result = await api.sendProfileEmailCode(address.trim());
        setChallenge(result.challenge);
        setCode("");
        setSendAfter(Date.now() + 60_000);
        setNotice("验证码已发送，请查收邮件。");
      } catch (err) {
        const retry = err instanceof ApiError ? err.retryAfterSeconds() : undefined;
        if (retry !== undefined) setSendAfter(Date.now() + retry * 1_000);
        throw err;
      }
    }, "无法发送验证码，请重试。");
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!challenge) {
      send();
      return;
    }
    if (!isValidTotpCode(code)) {
      setError("请输入邮件中的 6 位数字验证码。");
      return;
    }
    void write(async () => {
      const updated = await api.confirmProfileEmail(challenge, code);
      edit(null);
      setEmail(updated.email ?? null);
      setNotice("邮箱已验证。");
    }, "无法验证邮箱，请重试。");
  }

  return (
    <section className="card profile-device profile-email" aria-labelledby="profile-email-title">
      <div className="card__body">
        <div className="profile-device__heading">
          <div>
            <h2 id="profile-email-title">邮箱绑定</h2>
            <p aria-live="polite">{email === undefined ? (busy ? "正在读取邮箱…" : "邮箱读取失败") : email ?? "未绑定"}</p>
          </div>
          {email === undefined && error && (
            <Button variant="secondary" onClick={() => void read(true)} loading={busy} disabled={blocked}>重试</Button>
          )}
          {email !== undefined && address === null && (
            <Button variant="secondary" onClick={() => edit("")}>
              {email ? "更改邮箱" : "绑定邮箱"}
            </Button>
          )}
        </div>
        {notice && <p role="status">{notice}</p>}
        {error && <p role="alert" className="field__error">{error}</p>}
        {address !== null && (
          <form className="profile-device__form" onSubmit={submit}>
            <Field label="新邮箱地址" htmlFor="profile-email-address" required>
              <input id="profile-email-address" className="input" type="email" autoComplete="email" required
                maxLength={254} value={address} disabled={busy} onChange={(event) => edit(event.target.value)} />
            </Field>
            {challenge && (
              <Field label="邮箱验证码" htmlFor="profile-email-code" required>
                <input id="profile-email-code" className="input" inputMode="numeric" autoComplete="one-time-code"
                  maxLength={6} value={code} disabled={busy}
                  onChange={(event) => setCode(normalizeTotpInput(event.target.value))} />
              </Field>
            )}
            <div className="profile-device__actions">
              <Button type="submit" loading={busy} disabled={blocked || (!challenge && waitSeconds > 0)}>
                {challenge ? (email ? "确认更改" : "确认绑定") : "发送验证码"}
              </Button>
              {challenge && (
                <Button variant="secondary" disabled={busy || blocked || waitSeconds > 0} onClick={send}>重新发送</Button>
              )}
              <Button variant="secondary" disabled={busy} onClick={() => edit(null)}>取消</Button>
            </div>
            {waitSeconds > 0 && <p>{waitSeconds} 秒后可重新发送</p>}
          </form>
        )}
      </div>
    </section>
  );
}


function emailErrorMessage(error: ApiError): string {
  if (error.isInvalidField()) {
    for (const field of error.fieldErrors()) {
      if (field.field === "code") return "邮箱验证码不正确。";
      if (field.field === "email") {
        if (field.reason === "not_in_smtp_allowlist") return "此邮箱不在当前 SMTP 通道的收件范围内。";
        if (field.reason === "already_bound") return "此邮箱已绑定。";
        return "请输入有效的邮箱地址。";
      }
    }
  }
  return error.userMessage();
}

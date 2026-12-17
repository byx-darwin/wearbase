import { useEffect, useRef, useState, type FormEvent } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { api } from "../api";
import { ApiError } from "../api/errors";
import { DEFAULT_MOCK_CODE, isFixtureEnterpriseAuthorizeUrl } from "../auth/enterprise";
import { useAuthFlow } from "../auth/flow";
import { useRateLimit } from "../auth/ratelimit";
import { useSession } from "../auth/session";
import { rememberTotpReplacementIntent } from "../auth/totpReplacement";
import { Button } from "../components/Button";
import { PageHeader } from "../components/PageHeader";
import { QrCode } from "../components/QrCode";
import { RateLimitAlert } from "../components/RateLimitNotice";
import type { BeginTotpReplacementResponse } from "../generated";
import { ProfileEmail } from "./ProfileEmail";
import "./profile-device.css";

export function PersonalProfile() {
  return (
    <>
      <PageHeader title="个人详情" />
      <div className="profile-sections">
        <ProfileDevice />
        <ProfileEmail />
      </div>
    </>
  );
}

export function ProfileDevice() {
  const { replacementChallenge, setReplacementChallenge } = useAuthFlow();
  const [challenge, setChallenge] = useState(replacementChallenge);
  const [enrollment, setEnrollment] = useState<BeginTotpReplacementResponse | null>(null);
  const [manual, setManual] = useState(false);
  const [scanned, setScanned] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const { blocked } = useRateLimit();
  const location = useLocation();
  const navigate = useNavigate();
  const { session } = useSession();
  const [error, setError] = useState(
    typeof location.state?.replacementError === "string" ? location.state.replacementError : "",
  );
  const inFlight = useRef(false);

  useEffect(() => {
    setReplacementChallenge(null);
  }, [setReplacementChallenge]);

  function reset() {
    setChallenge(null);
    setEnrollment(null);
    setScanned(false);
    setManual(false);
  }

  async function run(action: () => Promise<void>, fallback: string) {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await action();
    } catch (err) {
      if (err instanceof ApiError && err.isChallengeExpired()) {
        reset();
        setError("本次设备更换已失效，请重新核验企业身份。");
      } else {
        setError(err instanceof ApiError ? err.userMessage() : fallback);
      }
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }

  function startReplacement() {
    void run(async () => {
      const { state, authorizeUrl } = await api.startTotpReplacement();
      const destination = new URL(authorizeUrl);
      if (destination.protocol !== "https:") throw new Error();
      rememberTotpReplacementIntent(state);
      if (import.meta.env.DEV && isFixtureEnterpriseAuthorizeUrl(authorizeUrl)) {
        const fixture = session?.userId === "admin"
          ? "admin-code"
          : session?.userId === "admin_reviewer"
            ? "reviewer-code"
            : DEFAULT_MOCK_CODE;
        const params = new URLSearchParams({ state, code: fixture });
        navigate(`/login/callback?${params}`);
        return;
      }
      window.location.assign(destination.toString());
    }, "无法发起企业身份核验，请重试。");
  }

  function verify(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || blocked || (enrollment && !scanned)) return;
    void run(async () => {
      if (enrollment) {
        await api.confirmTotpReplacement(enrollment.ticket);
        reset();
        setNotice("登录验证器已更换，原设备的动态码已失效。");
      } else if (challenge) {
        const next = await api.beginTotpReplacement(challenge);
        setScanned(false);
        setChallenge(null);
        setEnrollment(next);
      }
    }, "更换失败，请重试。");
  }

  const editing = Boolean(challenge || enrollment);

  return (
    <section className="card profile-device" aria-labelledby="profile-device-title">
      <div className="card__body">
        <div className="profile-device__heading">
          <div>
            <h2 id="profile-device-title">登录验证器</h2>
            <p>已绑定。登录时使用验证器 App 生成的动态码。</p>
          </div>
          {!editing && (
            <Button variant="secondary" onClick={startReplacement} loading={busy} disabled={blocked}>
              更换设备
            </Button>
          )}
        </div>
        <RateLimitAlert />
        {notice && <p role="status">{notice}</p>}
        {error && <p role="alert" className="field__error">{error}</p>}
        {editing && (
          <form className="profile-device__form" onSubmit={verify}>
            {enrollment ? (
              <div className="profile-device__enrollment">
                <p>请在新设备上扫描二维码并保存。确认后原设备立即失效，下次登录请使用新设备。</p>
                <QrCode value={enrollment.otpauthUri} alt="新验证器绑定二维码" />
                <Button variant="ghost" onClick={() => setManual(!manual)}>
                  {manual ? "隐藏手动密钥" : "无法扫码？展开手动密钥"}
                </Button>
                {manual && <code aria-label="手动绑定密钥">{enrollment.secret}</code>}
              </div>
            ) : (
              <p>企业身份已核验。请准备好新设备上的验证器。</p>
            )}
            {enrollment && (
              <label>
                <input type="checkbox" checked={scanned} disabled={busy}
                  onChange={(event) => setScanned(event.target.checked)} />
                我已在新设备上保存登录验证器
              </label>
            )}
            <div className="profile-device__actions">
              <Button type="submit" loading={busy} disabled={blocked || (!!enrollment && !scanned)}>
                {enrollment ? "确认更换" : "显示绑定二维码"}
              </Button>
              <Button variant="secondary" disabled={busy} onClick={() => { reset(); setError(""); }}>
                取消
              </Button>
            </div>
          </form>
        )}
      </div>
    </section>
  );
}

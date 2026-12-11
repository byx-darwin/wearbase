import { useCallback, useEffect, useRef, useState } from "react";
import { Link, Navigate, useLocation } from "react-router-dom";
import { api } from "../api";
import { ApiError } from "../api/errors";
import type { TotpBinding } from "../api/types";
import { useAuthFlow } from "../auth/flow";
import { adminHomePath, readAdminReturnTo } from "../auth/landing";
import { useRateLimit } from "../auth/ratelimit";
import { useSession } from "../auth/session";
import { Button } from "../components/Button";
import { Field } from "../components/Field";
import { PageHeader } from "../components/PageHeader";
import { QrCode } from "../components/QrCode";
import { RateLimitAlert } from "../components/RateLimitNotice";
import { isValidTotpCode, normalizeTotpInput } from "../lib/totp";

export function TotpSetup() {
  const { challenge, clearChallenge } = useAuthFlow();
  const { signIn } = useSession();
  const { state } = useLocation();
  const { blocked } = useRateLimit();

  const [binding, setBinding] = useState<TotpBinding | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [showSecret, setShowSecret] = useState(false);
  const [code, setCode] = useState("");
  const [codeError, setCodeError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [destination, setDestination] = useState<string>();
  const [expired, setExpired] = useState(false);
  const startedRef = useRef(false);

  // 获取首次绑定信息；429/503/网络中断时保留错误并提供按限流窗口控制的手动重取，
  // 挑战过期（40103）则清理挑战并回到登录页重新发起企业登录。
  const loadBinding = useCallback(async () => {
    if (!challenge) {
      return;
    }
    setLoading(true);
    setLoadError(null);
    try {
      const data = await api.beginTotpBinding(challenge);
      setBinding(data);
    } catch (err) {
      if (err instanceof ApiError && err.isChallengeExpired()) {
        clearChallenge();
        setExpired(true);
        return;
      }
      setLoadError(err instanceof ApiError ? err.userMessage() : "无法加载绑定信息，请重试。");
    } finally {
      setLoading(false);
    }
  }, [challenge, clearChallenge]);

  useEffect(() => {
    if (!challenge || startedRef.current) {
      return;
    }
    startedRef.current = true;
    void loadBinding();
  }, [challenge, loadBinding]);

  if (destination || !challenge) {
    return <Navigate to={destination ?? "/login"} replace
      state={expired ? { message: "验证已过期，请重新登录。" } : undefined} />;
  }

  async function handleSubmit(event: React.FormEvent) {
    event.preventDefault();
    if (!isValidTotpCode(code)) {
      setCodeError("请输入 6 位数字验证码。");
      return;
    }
    setCodeError(null);
    setSubmitting(true);
    try {
      const session = await api.verifyTotp(challenge ?? "", code);
      setDestination(readAdminReturnTo(state?.returnTo) ?? adminHomePath);
      clearChallenge();
      signIn(session);
    } catch (err) {
      if (err instanceof ApiError && err.isChallengeExpired()) {
        clearChallenge();
        setExpired(true);
        return;
      }
      setCodeError(err instanceof ApiError ? err.userMessage() : "验证失败，请重试。");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <main className="centered centered--narrow">
      <PageHeader
        title="首次绑定验证器"
        subtitle="使用验证器 App 扫码或录入密钥，完成绑定后才能进入后台。"
      />

      <div className="card">
        <div className="card__body">
          <RateLimitAlert />
          <ol style={{ margin: "0 0 20px", paddingLeft: 20, color: "var(--muted)" }}>
            <li>在手机验证器 App 中选择「扫描二维码」或「手动输入密钥」。</li>
            <li>录入后填写 App 显示的 6 位动态验证码。</li>
            <li>验证通过即完成绑定并进入后台。</li>
          </ol>

          {loading ? (
            <div className="skeleton" style={{ width: 200, height: 200 }} aria-hidden="true" />
          ) : null}

          {loadError ? (
            <div className="state" role="alert">
              <p className="state__title">{loadError}</p>
              <div style={{ display: "flex", gap: 8, justifyContent: "center" }}>
                <Button variant="secondary" onClick={() => void loadBinding()} disabled={blocked}>
                  重试获取绑定信息
                </Button>
                <Link className="btn btn--ghost" to="/login">
                  返回登录
                </Link>
              </div>
            </div>
          ) : null}

          {binding ? (
            <div style={{ textAlign: "center" }}>
              <QrCode value={binding.otpauthUri} alt="TOTP 绑定二维码" />
              <div style={{ marginTop: 16 }}>
                <Button variant="ghost" onClick={() => setShowSecret((value) => !value)}>
                  {showSecret ? "隐藏手动密钥" : "无法扫码？展开手动密钥"}
                </Button>
                {showSecret ? (
                  <div className="diff-block" style={{ textAlign: "left", marginTop: 12 }}>
                    <div className="card-row__label">密钥</div>
                    <div className="card-row__value mono">{binding.secret}</div>
                  </div>
                ) : null}
              </div>
            </div>
          ) : null}

          <form onSubmit={handleSubmit} noValidate>
            <Field
              label="6 位验证码"
              htmlFor="totp-code"
              error={codeError ?? undefined}
              hint="验证器上每 30 秒更新一次。"
            >
              <input
                id="totp-code"
                className="input input--code"
                value={code}
                onChange={(event) => setCode(normalizeTotpInput(event.target.value))}
                inputMode="numeric"
                autoComplete="one-time-code"
                maxLength={6}
                placeholder="000000"
                aria-invalid={codeError ? "true" : undefined}
              />
            </Field>
            <Button block type="submit" loading={submitting} disabled={loading || !binding || blocked}>
              验证并绑定
            </Button>
          </form>
        </div>
      </div>
    </main>
  );
}

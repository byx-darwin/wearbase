import { useState } from "react";
import { Navigate, useLocation } from "react-router-dom";
import { api } from "../api";
import { ApiError } from "../api/errors";
import { useAuthFlow } from "../auth/flow";
import { adminHomePath, readAdminReturnTo } from "../auth/landing";
import { useRateLimit } from "../auth/ratelimit";
import { useSession } from "../auth/session";
import { Button } from "../components/Button";
import { Field } from "../components/Field";
import { PageHeader } from "../components/PageHeader";
import { RateLimitAlert } from "../components/RateLimitNotice";
import { isValidTotpCode, normalizeTotpInput } from "../lib/totp";

export function TotpVerify() {
  const { challenge, clearChallenge } = useAuthFlow();
  const { signIn } = useSession();
  const { state } = useLocation();
  const { blocked } = useRateLimit();

  const [code, setCode] = useState("");
  const [codeError, setCodeError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [destination, setDestination] = useState<string>();

  if (destination || !challenge) {
    return <Navigate to={destination ?? "/login"} replace />;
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
        title="验证身份"
        subtitle="请输入验证器上的 6 位动态验证码完成登录。"
      />

      <div className="card">
        <div className="card__body">
          <RateLimitAlert />
          <form onSubmit={handleSubmit} noValidate>
            <Field
              label="6 位验证码"
              htmlFor="totp-code"
              error={codeError ?? undefined}
              hint="若持续失败，请核对设备自动时间是否开启。"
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
            <Button block type="submit" loading={submitting} disabled={blocked}>
              验证并登录
            </Button>
          </form>
          <div style={{ textAlign: "center", marginTop: 16, fontSize: 13, color: "var(--muted)" }}>
            丢失验证器？请联系管理员处理。
          </div>
        </div>
      </div>
    </main>
  );
}

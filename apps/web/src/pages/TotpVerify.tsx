import { useState } from "react";
import { Navigate, useLocation } from "react-router-dom";
import { useAuthFlow } from "../auth/flow";
import { adminHomePath, readAdminReturnTo } from "../auth/landing";
import { useRateLimit } from "../auth/ratelimit";
import { useSession } from "../auth/session";
import { TotpLoginForm } from "../components/TotpLoginForm";
import { PageHeader } from "../components/PageHeader";
import { RateLimitAlert } from "../components/RateLimitNotice";

export function TotpVerify() {
  const { challenge, clearChallenge } = useAuthFlow();
  const { signIn } = useSession();
  const { state } = useLocation();
  const { blocked } = useRateLimit();

  const [destination, setDestination] = useState<string>();

  if (destination || !challenge) {
    return <Navigate to={destination ?? "/login"} replace />;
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
          <TotpLoginForm
            challenge={challenge}
            disabled={blocked}
            onExpired={clearChallenge}
            onVerified={(session) => {
              setDestination(readAdminReturnTo(state?.returnTo) ?? adminHomePath);
              clearChallenge();
              signIn(session);
            }}
          />
          <div style={{ textAlign: "center", marginTop: 16, fontSize: 13, color: "var(--muted)" }}>
            丢失验证器？请联系管理员处理。
          </div>
        </div>
      </div>
    </main>
  );
}

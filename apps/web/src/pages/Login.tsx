import { useState } from "react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import { ApiError } from "../api/errors";
import { beginEnterpriseAuth, DEFAULT_MOCK_CODE, MOCK_IDENTITIES } from "../auth/enterprise";
import { useRateLimit } from "../auth/ratelimit";
import { Alert } from "../components/Alert";
import { Button } from "../components/Button";
import { RateLimitAlert } from "../components/RateLimitNotice";

interface LocationState {
  message?: string;
  from?: { pathname: string };
}

export function Login() {
  const navigate = useNavigate();
  const location = useLocation();
  const locationState = (location.state ?? {}) as LocationState;
  const { blocked } = useRateLimit();

  const [mockCode, setMockCode] = useState(DEFAULT_MOCK_CODE);
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function handleLogin() {
    setStarting(true);
    setError(null);
    try {
      await beginEnterpriseAuth("LOGIN", mockCode, navigate);
    } catch (err) {
      setError(err instanceof ApiError ? err.userMessage() : "无法发起登录，请稍后重试。");
    } finally {
      setStarting(false);
    }
  }

  return (
    <main className="centered centered--narrow">
      <header style={{ textAlign: "center", marginBottom: 24 }}>
        <div style={{ fontSize: 40 }} aria-hidden="true">
          ⌚
        </div>
        <h1 tabIndex={-1}>WearBase 运营后台</h1>
        <p className="subtitle" style={{ color: "var(--muted)", marginTop: 8 }}>
          企业身份统一认证 · 每次登录强制 TOTP
        </p>
      </header>

      <div className="card">
        <div className="card__body">
          {locationState.message ? <Alert kind="success">{locationState.message}</Alert> : null}
          {error ? <Alert kind="error">{error}</Alert> : null}
          <RateLimitAlert />

          {import.meta.env.DEV ? (
            <div className="field">
              <label className="field__label" htmlFor="mock-identity">
                模拟企业身份（仅开发环境）
              </label>
              <select
                id="mock-identity"
                className="select"
                value={mockCode}
                onChange={(event) => setMockCode(event.target.value)}
              >
                {MOCK_IDENTITIES.map((identity) => (
                  <option key={identity.code} value={identity.code}>
                    {identity.label}
                  </option>
                ))}
              </select>
            </div>
          ) : null}

          <Button block onClick={handleLogin} loading={starting} disabled={blocked}>
            使用企业账号登录
          </Button>

          <div
            style={{
              display: "flex",
              justifyContent: "center",
              gap: 24,
              marginTop: 20,
              fontSize: 14,
            }}
          >
            <Link to="/access/apply">申请开通</Link>
            <Link to="/access/status">查询申请</Link>
          </div>
        </div>
      </div>
    </main>
  );
}

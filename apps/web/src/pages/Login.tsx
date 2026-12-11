import { ArrowRight, LayoutGrid, LockKeyhole } from "lucide-react";
import { useEffect, useState } from "react";
import { createPath, Link, useLocation, useNavigate, type Path } from "react-router-dom";
import { ApiError } from "../api/errors";
import { beginEnterpriseAuth, DEFAULT_MOCK_CODE, MOCK_IDENTITIES } from "../auth/enterprise";
import { useRateLimit } from "../auth/ratelimit";
import { Alert } from "../components/Alert";
import { Button } from "../components/Button";
import { RateLimitAlert } from "../components/RateLimitNotice";
import "./login.css";

interface LocationState {
  message?: string;
  from?: Partial<Path>;
}

export function Login() {
  const navigate = useNavigate();
  const location = useLocation();
  const locationState = (location.state ?? {}) as LocationState;
  const { blocked } = useRateLimit();

  const [mockCode, setMockCode] = useState(DEFAULT_MOCK_CODE);
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    document.title = "登录 · WearBase";
  }, []);

  async function handleLogin() {
    setStarting(true);
    setError(null);
    try {
      await beginEnterpriseAuth("LOGIN", mockCode, navigate, {
        returnTo: locationState.from ? createPath(locationState.from) : undefined,
      });
    } catch (err) {
      setError(err instanceof ApiError ? err.userMessage() : "无法发起登录，请稍后重试。");
    } finally {
      setStarting(false);
    }
  }

  return (
    <main className="wb-login">
      <div className="wb-login__card">
        <div className="wb-login__brand">
          <span className="wb-login__brand-icon"><LayoutGrid size={21} aria-hidden="true" /></span>
          <b>WearBase</b>
        </div>
        <h1 tabIndex={-1}>登录管理控制台</h1>
        <p className="wb-login__description">请使用企业账号核验员工身份。</p>
        <div className="wb-login__actions">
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
            使用企业账号登录 <ArrowRight size={16} aria-hidden="true" />
          </Button>
        </div>
        <nav className="wb-login__links" aria-label="开通帮助">
          <Link to="/access/apply">申请开通</Link>
          <Link to="/access/status">查询申请</Link>
        </nav>
        <div className="wb-login__note">
          <LockKeyhole size={14} aria-hidden="true" />
          登录需要验证器动态码
        </div>
      </div>
    </main>
  );
}

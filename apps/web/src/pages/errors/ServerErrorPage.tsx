import { useNavigate } from "react-router-dom";
import { useSession } from "../../auth/session";
import { Button } from "../../components/Button";

interface ServerErrorPageProps {
  requestId?: string;
  onRetry?: () => void;
}

/** 500 / 503 / 网络中断的全局异常页，隐藏内部细节，提供重试与安全返回。 */
export function ServerErrorPage({ requestId, onRetry }: ServerErrorPageProps) {
  const navigate = useNavigate();
  const { session } = useSession();

  return (
    <main className="centered centered--narrow">
      <div className="card">
        <div className="card__body">
          <div className="state">
            <h1 tabIndex={-1} style={{ fontSize: 20 }}>
              暂时无法加载
            </h1>
            <p>服务暂时不可用，请稍后重试。</p>
            {requestId ? (
              <p className="mono" style={{ fontSize: 12 }}>
                请求 ID：{requestId}
              </p>
            ) : null}
            <div style={{ display: "flex", gap: 8 }}>
              {onRetry ? (
                <Button variant="secondary" onClick={onRetry}>
                  重试
                </Button>
              ) : null}
              <Button onClick={() => navigate(session ? "/admin" : "/login", { replace: true })}>
                返回首页
              </Button>
            </div>
          </div>
        </div>
      </div>
    </main>
  );
}

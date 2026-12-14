import { useNavigate } from "react-router-dom";
import { useSession } from "../../auth/session";
import { Button } from "../../components/Button";

/** 404 未知路径异常页。 */
export function NotFoundPage() {
  const navigate = useNavigate();
  const { session } = useSession();

  return (
    <main className="centered centered--narrow">
      <div className="card">
        <div className="card__body">
          <div className="state">
            <h1 tabIndex={-1} style={{ fontSize: 20 }}>
              找不到此页面
            </h1>
            <p>你访问的地址不存在或已被移除。</p>
            <Button onClick={() => navigate(session ? "/admin" : "/login", { replace: true })}>
              返回首页
            </Button>
          </div>
        </div>
      </div>
    </main>
  );
}

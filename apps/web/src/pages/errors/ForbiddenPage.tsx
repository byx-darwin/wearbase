import { useNavigate } from "react-router-dom";
import { firstLandingPath } from "../../auth/landing";
import { useSession } from "../../auth/session";
import { Button } from "../../components/Button";

/** 403 无权访问页：保留有效会话，提供返回可访问首页入口。 */
export function ForbiddenPage() {
  const { session } = useSession();
  const navigate = useNavigate();
  const home = session ? firstLandingPath(session) : null;

  return (
    <div className="card">
      <div className="card__body">
        <div className="state">
          <p className="state__title">无权访问此页面</p>
          <p>你当前的角色没有访问此内容的权限。</p>
          {home ? (
            <Button onClick={() => navigate(home, { replace: true })}>返回可访问首页</Button>
          ) : (
            <Button onClick={() => navigate("/login", { replace: true })}>返回登录</Button>
          )}
        </div>
      </div>
    </div>
  );
}

import { useNavigate } from "react-router-dom";
import { adminHomePath } from "../../auth/landing";
import { useSession } from "../../auth/session";
import { Button } from "../../components/Button";

/** 403 无权访问页：保留有效会话，提供返回可访问首页入口。 */
export function ForbiddenPage() {
  const { session } = useSession();
  const navigate = useNavigate();

  return (
    <div className="card">
      <div className="card__body">
        <div className="state">
          <p className="state__title">无权访问此页面</p>
          <p>你当前的角色没有访问此内容的权限。</p>
          {session ? (
            <Button onClick={() => navigate(adminHomePath, { replace: true })}>返回工作台</Button>
          ) : (
            <Button onClick={() => navigate("/login", { replace: true })}>返回登录</Button>
          )}
        </div>
      </div>
    </div>
  );
}

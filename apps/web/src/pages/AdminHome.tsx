import { Navigate } from "react-router-dom";
import { firstLandingPath } from "../auth/landing";
import { useSession } from "../auth/session";
import { EmptyState } from "../components/EmptyState";

export function AdminHome() {
  const { session } = useSession();
  if (!session) {
    return <Navigate to="/login" replace />;
  }
  const path = firstLandingPath(session);
  if (path) {
    return <Navigate to={path} replace />;
  }
  return (
    <div className="card">
      <div className="card__body">
        <EmptyState
          title="暂无可访问模块"
          description="请联系管理员为你分配角色权限。"
        />
      </div>
    </div>
  );
}

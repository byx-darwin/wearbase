import type { ReactNode } from "react";
import { hasPermission, useSession } from "../auth/session";

interface PermissionGateProps {
  permission: string;
  children: ReactNode;
  fallback?: ReactNode;
}

/** 按服务端权能隐藏无权操作；前端隐藏仅改善体验，不替代服务端鉴权。 */
export function PermissionGate({ permission, children, fallback = null }: PermissionGateProps) {
  const { session } = useSession();
  if (!hasPermission(session, permission)) {
    return <>{fallback}</>;
  }
  return <>{children}</>;
}

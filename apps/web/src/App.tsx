import { useEffect } from "react";
import { Navigate, Outlet, Route, Routes } from "react-router-dom";
import { useSession } from "./auth/session";
import { RequireAuth, RequirePermission } from "./auth/guards";
import { AppShell } from "./components/AppShell";
import { AdminHome } from "./pages/AdminHome";
import { ApplicationStatus } from "./pages/ApplicationStatus";
import { AuditEvents } from "./pages/AuditEvents";
import { Apply } from "./pages/Apply";
import { EnterpriseCallback } from "./pages/EnterpriseCallback";
import { Integrations } from "./pages/Integrations";
import { Login } from "./pages/Login";
import { Permissions } from "./pages/Permissions";
import { Review } from "./pages/Review";
import { RateLimits } from "./pages/RateLimits";
import { Roles } from "./pages/Roles";
import { StepUpPolicies } from "./pages/StepUpPolicies";
import { TotpSetup } from "./pages/TotpSetup";
import { TotpVerify } from "./pages/TotpVerify";
import { Users } from "./pages/Users";
import { NotFoundPage } from "./pages/errors/NotFoundPage";
import { ServerErrorPage } from "./pages/errors/ServerErrorPage";

// 受保护后台布局：以 sessionId 为 key，切换账号时强制重挂整个子树，
// 重置页面局部状态（审批详情、待核对草稿等），配合 SessionProvider 清空旧查询缓存。
function AdminLayout() {
  const { session } = useSession();
  return (
    <AppShell key={session?.sessionId ?? "anonymous"}>
      <Outlet />
    </AppShell>
  );
}

export default function App() {
  const { refresh } = useSession();

  useEffect(() => {
    void refresh();
  }, [refresh]);

  return (
    <Routes>
      <Route path="/" element={<Navigate to="/login" replace />} />
      <Route path="/login" element={<Login />} />
      <Route path="/login/callback" element={<EnterpriseCallback />} />
      <Route path="/access/apply" element={<Apply />} />
      <Route path="/access/status" element={<ApplicationStatus />} />
      <Route path="/security/totp/setup" element={<TotpSetup />} />
      <Route path="/security/totp/verify" element={<TotpVerify />} />

      <Route
        path="/admin"
        element={
          <RequireAuth>
            <AdminLayout />
          </RequireAuth>
        }
      >
        <Route index element={<AdminHome />} />
        <Route path="storage" element={<Integrations key="storage" section="storage" />} />
        <Route path="notifications" element={<Integrations key="notification" section="notification" />} />
        <Route
          path="users"
          element={
            <RequirePermission permission="user:read">
              <Users />
            </RequirePermission>
          }
        />
        <Route
          path="roles"
          element={
            <RequirePermission permission="role:read">
              <Roles />
            </RequirePermission>
          }
        />
        <Route
          path="permissions"
          element={
            <RequirePermission permission="permission:read">
              <Permissions />
            </RequirePermission>
          }
        />
        <Route
          path="security/step-up"
          element={
            <RequirePermission permission="security:policy:manage">
              <StepUpPolicies />
            </RequirePermission>
          }
        />
        <Route
          path="rate-limits"
          element={
            <RequirePermission permission="rate-limit:manage">
              <RateLimits />
            </RequirePermission>
          }
        />
        <Route
          path="audit"
          element={
            <RequirePermission permission="audit:read">
              <AuditEvents />
            </RequirePermission>
          }
        />
        <Route
          path="access/review"
          element={
            <RequirePermission permission="access:review">
              <Review />
            </RequirePermission>
          }
        />
      </Route>

      <Route path="/error" element={<ServerErrorPage />} />
      <Route path="*" element={<NotFoundPage />} />
    </Routes>
  );
}

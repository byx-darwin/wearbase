import { lazy, Suspense, useEffect } from "react";
import { Navigate, Outlet, Route, Routes, useLocation } from "react-router-dom";
import { useSession } from "./auth/session";
import { RequireAuth, RequirePermission } from "./auth/guards";
import { AppShell } from "./components/AppShell";
import { FullPageLoader } from "./components/FullPageLoader";
import { AdminHome } from "./pages/AdminHome";
import { ApplicationStatus } from "./pages/ApplicationStatus";
import { AuditEvents } from "./pages/AuditEvents";
import { Apply } from "./pages/Apply";
import { EnterpriseCallback } from "./pages/EnterpriseCallback";
import { Login } from "./pages/Login";
import { TotpVerify } from "./pages/TotpVerify";
import { NotFoundPage } from "./pages/errors/NotFoundPage";
import { ServerErrorPage } from "./pages/errors/ServerErrorPage";

function AuditRoute() {
  const { search } = useLocation();
  const params = new URLSearchParams(search);
  if (params.get("tab") !== "incidents") return <AuditEvents />;
  params.delete("tab");
  return <Navigate replace to={{ pathname:"/admin/monitor/incidents", search:params.toString() }} />;
}

const Monitor = lazy(() => import("./pages/monitor/Monitor"));
const Departments = lazy(() => import("./pages/Departments").then(module => ({ default: module.Departments })));
const Integrations = lazy(() => import("./pages/Integrations").then(module => ({ default: module.Integrations })));
const ApiResources = lazy(() => import("./pages/Catalog").then(module => ({ default: module.ApiResources })));
const MenuRules = lazy(() => import("./pages/Catalog").then(module => ({ default: module.MenuRules })));
const Permissions = lazy(() => import("./pages/Permissions").then(module => ({ default: module.Permissions })));
const PersonalProfile = lazy(() => import("./pages/ProfileDevice").then(module => ({ default: module.PersonalProfile })));
const Review = lazy(() => import("./pages/Review").then(module => ({ default: module.Review })));
const RateLimits = lazy(() => import("./pages/RateLimits").then(module => ({ default: module.RateLimits })));
const Roles = lazy(() => import("./pages/Roles").then(module => ({ default: module.Roles })));
const StepUpPolicies = lazy(() => import("./pages/StepUpPolicies").then(module => ({ default: module.StepUpPolicies })));
const TotpSetup = lazy(() => import("./pages/TotpSetup").then(module => ({ default: module.TotpSetup })));
const Users = lazy(() => import("./pages/Users").then(module => ({ default: module.Users })));

// 受保护后台布局：以 sessionId 为 key，切换账号时强制重挂整个子树，
// 重置页面局部状态（审批详情、待核对草稿等），配合 SessionProvider 清空旧查询缓存。
function AdminLayout() {
  const { session } = useSession();
  return (
    <AppShell key={session?.sessionId ?? "anonymous"}>
      <Suspense fallback={<FullPageLoader label="正在加载页面" />}>
        <Outlet />
      </Suspense>
    </AppShell>
  );
}

function AdminAlias({ to, tab }: { to: string; tab?: string }) {
  const { search, hash } = useLocation();
  const query = new URLSearchParams(search);
  if (tab) {
    query.set("tab", tab);
  }
  return <Navigate to={{ pathname: to, search: tab ? query.toString() : search, hash }} replace />;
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
      <Route path="/security/totp/setup" element={
        <Suspense fallback={<FullPageLoader label="正在加载页面" />}><TotpSetup /></Suspense>
      } />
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
        <Route path="monitor/*" element={<Monitor />} />
        <Route path="profile" element={<PersonalProfile />} />
        <Route path="departments" element={<Departments />} />
        <Route path="dashboard" element={<AdminAlias to="/admin" />} />
        <Route path="storage-config" element={<AdminAlias to="/admin/storage" />} />
        <Route path="storage-config/buckets" element={<AdminAlias to="/admin/storage" tab="buckets" />} />
        <Route path="storage-config/locations" element={<AdminAlias to="/admin/storage" tab="locations" />} />
        <Route path="sms-config" element={<AdminAlias to="/admin/notifications" />} />
        <Route path="sms-config/templates" element={<AdminAlias to="/admin/notifications" tab="templates" />} />
        <Route path="sms-config/scenarios" element={<AdminAlias to="/admin/notifications" tab="scenarios" />} />
        <Route path="limits" element={<AdminAlias to="/admin/rate-limits" />} />
        <Route path="storage" element={<Integrations key="storage" section="storage" />} />
        <Route path="notifications" element={<Integrations key="notification" section="notification" />} />
        <Route path="rules" element={<RequirePermission permission="permission:read"><MenuRules /></RequirePermission>} />
        <Route path="apis" element={<RequirePermission permission="permission:read"><ApiResources /></RequirePermission>} />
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
              <AuditRoute />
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

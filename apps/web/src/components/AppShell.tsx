import { useState, type ReactNode } from "react";
import { NavLink } from "react-router-dom";
import { integrationPermissions } from "../api/integrations";
import { hasPermission, useSession } from "../auth/session";
import { useRateLimit } from "../auth/ratelimit";
import { Button } from "./Button";

interface NavItem {
  to: string;
  label: string;
  permission: string | readonly string[];
}

const NAV_ITEMS: NavItem[] = [
  { to: "/admin/users", label: "用户管理", permission: "user:read" },
  { to: "/admin/roles", label: "角色管理", permission: "role:read" },
  { to: "/admin/permissions", label: "权限字典", permission: "permission:read" },
  { to: "/admin/security/step-up", label: "二次验证策略", permission: "security:policy:manage" },
  { to: "/admin/audit", label: "审计记录", permission: "audit:read" },
  { to: "/admin/rate-limits", label: "限流配置", permission: "rate-limit:manage" },
  { to: "/admin/storage", label: "对象存储", permission: integrationPermissions.storage },
  { to: "/admin/notifications", label: "通知渠道", permission: integrationPermissions.notification },
  { to: "/admin/access/review", label: "申请审批", permission: "access:review" },
];

export function AppShell({ children }: { children: ReactNode }) {
  const { session, signOut } = useSession();
  const { blocked } = useRateLimit();
  const [drawerOpen, setDrawerOpen] = useState(false);

  const permittedItems = NAV_ITEMS.filter((item) =>
    typeof item.permission === "string"
      ? hasPermission(session, item.permission)
      : item.permission.some((permission) => hasPermission(session, permission)),
  );

  // 退出成功/会话失效后由 RequireAuth（会话清空）重定向登录；结果未知时
  // RequireAuth 会以全局 LogoutMask 遮蔽后台并仅提供「重试退出」。
  function handleLogout() {
    void signOut();
  }

  return (
    <div className="app-shell">
      <header className="topbar">
        <button
          type="button"
          className="btn btn--ghost menu-toggle"
          aria-label="打开导航菜单"
          aria-expanded={drawerOpen}
          onClick={() => setDrawerOpen((value) => !value)}
        >
          ☰
        </button>
        <div className="topbar__brand">
          <span aria-hidden="true">⌚</span>
          <span>WearBase 运营后台</span>
        </div>
        <div className="topbar__spacer" />
        <div className="topbar__account">
          <span className="mono" style={{ fontSize: 13, color: "var(--muted)" }}>
            {session?.userId ?? ""}
          </span>
          <Button variant="ghost" onClick={handleLogout} disabled={blocked}>
            退出登录
          </Button>
        </div>
      </header>

      <nav className={`sidebar${drawerOpen ? " sidebar--open" : ""}`} aria-label="主导航">
        <ul className="nav-list">
          {permittedItems.map((item) => (
            <li key={item.to}>
              <NavLink
                to={item.to}
                className="nav-link"
                onClick={() => setDrawerOpen(false)}
              >
                {item.label}
              </NavLink>
            </li>
          ))}
        </ul>
      </nav>

      {drawerOpen ? (
        <div
          className="sidebar-backdrop"
          aria-hidden="true"
          onClick={() => setDrawerOpen(false)}
        />
      ) : null}

      <main className="content">{children}</main>
    </div>
  );
}

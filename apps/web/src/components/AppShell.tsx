import {
  ChevronDown, ChevronRight, LayoutGrid, LogOut, Menu, PanelLeftClose, PanelLeftOpen,
  UserRound, X,
} from "lucide-react";
import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { NavLink, useLocation } from "react-router-dom";
import { adminNavigation, resolveAdminNavigation, type AdminNavItem } from "../adminNavigation";
import { useMenuRules } from "../auth/menuRules";
import { useRateLimit } from "../auth/ratelimit";
import { hasPermission, useSession } from "../auth/session";
import "./app-shell.css";

const pageTitles = new Map<string, string>(adminNavigation.flatMap(({ items }) => items.map(({ to, label }) => [to, label])));
pageTitles.set("/admin/profile", "个人详情");
pageTitles.set("/admin/security/step-up", "二次验证策略");

function NavigationGroup({ label, items, pathname, close }: {
  label: string;
  items: AdminNavItem[];
  pathname: string;
  close: () => void;
}) {
  const id = useId();
  const [expanded, setExpanded] = useState(true);
  const containsCurrent = !expanded && items.some(({ to }) => to === pathname);
  const Chevron = expanded ? ChevronDown : ChevronRight;

  return (
    <div className="wb-nav-group">
      <button
        type="button"
        className="wb-nav-group__toggle"
        aria-label={(expanded ? "收起" : "展开") + label}
        aria-controls={id}
        aria-expanded={expanded}
        aria-description={containsCurrent ? "包含当前页面" : undefined}
        data-current={containsCurrent || undefined}
        onClick={() => setExpanded((value) => !value)}
      >
        {label}<Chevron size={16} aria-hidden="true" />
      </button>
      <ul id={id} hidden={!expanded}>
        {items.map(({ to, label: text, icon: Icon }) => (
          <li key={to}>
            <NavLink to={to} end className="wb-nav-link" onClick={close}>
              <Icon size={18} aria-hidden="true" /><span>{text}</span>
            </NavLink>
          </li>
        ))}
      </ul>
    </div>
  );
}

export function AppShell({ children }: { children: ReactNode }) {
  const { session, signOut } = useSession();
  const { blocked } = useRateLimit();
  const rules = useMenuRules();
  const { pathname } = useLocation();
  const currentPath = pathname.replace(/\/$/, "");
  const title = rules.data?.items.find(({ path }) => path === currentPath)?.title ?? pageTitles.get(currentPath) ?? "控制台";
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [navCollapsed, setNavCollapsed] = useState(false);
  const sidebarId = useId();
  const sidebar = useRef<HTMLElement>(null);
  const menuButton = useRef<HTMLButtonElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  const main = useRef<HTMLElement>(null);
  const restoreFocus = useRef<"menu" | "main" | undefined>(undefined);
  const account = session?.userId ?? "";
  const avatar = account ? Array.from(account)[0].toUpperCase() : <UserRound size={17} />;

  useEffect(() => {
    document.title = `${title} · WearBase`;
  }, [title]);

  useLayoutEffect(() => {
    if (drawerOpen) {
      closeButton.current?.focus();
    } else if (restoreFocus.current) {
      const target = restoreFocus.current === "menu" ? menuButton.current : main.current;
      restoreFocus.current = undefined;
      target?.focus({ preventScroll: true });
    }
  }, [drawerOpen]);

  useEffect(() => {
    const mobile = window.matchMedia?.("(max-width: 850px)");
    function closeOnDesktop(event: MediaQueryListEvent) {
      if (drawerOpen && !event.matches) {
        restoreFocus.current = "main";
        setDrawerOpen(false);
      }
    }
    mobile?.addEventListener("change", closeOnDesktop);
    return () => mobile?.removeEventListener("change", closeOnDesktop);
  }, [drawerOpen]);

  function closeNavigation(focus: "menu" | "main") {
    if (!drawerOpen) return;
    restoreFocus.current = focus;
    setDrawerOpen(false);
  }

  function keepFocus(event: KeyboardEvent<HTMLElement>) {
    if (!drawerOpen) return;
    if (event.key === "Escape") {
      event.preventDefault();
      closeNavigation("menu");
      return;
    }
    if (event.key !== "Tab") return;
    const first = closeButton.current;
    const links = Array.from(sidebar.current?.querySelectorAll<HTMLElement>("a[href], nav button") ?? [])
      .filter((element) => !element.closest("[hidden]"));
    const last = links[links.length - 1] ?? first;
    if (event.target !== (event.shiftKey ? first : last)) return;
    event.preventDefault();
    (event.shiftKey ? last : first)?.focus();
  }

  return (
    <div className="wb-shell" data-nav-collapsed={navCollapsed || undefined}>
      <a href="#main-content" className="wb-skip-link" inert={drawerOpen}>跳到主内容</a>
      {drawerOpen ? <div className="wb-nav-veil" aria-hidden="true" onClick={() => closeNavigation("menu")} /> : null}
      <aside
        id={sidebarId}
        ref={sidebar}
        className="wb-sidebar"
        aria-label={drawerOpen ? "导航菜单" : undefined}
        aria-modal={drawerOpen || undefined}
        role={drawerOpen ? "dialog" : undefined}
        hidden={navCollapsed && !drawerOpen}
        onKeyDown={keepFocus}
      >
        <div className="wb-sidebar__brand">
          <span className="wb-sidebar__brand-icon"><LayoutGrid size={19} aria-hidden="true" /></span>
          <div><b>WearBase</b><small>管理控制台</small></div>
          <button type="button" ref={closeButton} className="wb-icon-button wb-sidebar__close" aria-label="关闭导航"
            onClick={() => closeNavigation("menu")}><X size={19} aria-hidden="true" /></button>
        </div>
        <nav aria-label="主导航">
          {resolveAdminNavigation(rules.data?.items ?? []).map(({ label, items }) => {
            const available = items.filter(({ permissions, override }) =>
              !override?.hidden && (!permissions || permissions.some((permission) => hasPermission(session, permission))),
            );
            return available.length > 0 ? (
              <NavigationGroup key={label} label={label} items={available} pathname={currentPath} close={() => closeNavigation("main")} />
            ) : null;
          })}
        </nav>
        {account ? (
          <NavLink to="/admin/profile" className="wb-sidebar__account" title={account} onClick={() => closeNavigation("main")}>
            <span className="wb-avatar" aria-hidden="true">{avatar}</span>
            <span><b>{account}</b><small>个人详情</small></span>
          </NavLink>
        ) : null}
      </aside>
      <div className="wb-main-area" inert={drawerOpen}>
        <header className="wb-topbar">
          <div className="wb-topbar__crumb">
            <button type="button" ref={menuButton} className="wb-icon-button wb-topbar__mobile-toggle" aria-label="打开导航"
              aria-expanded={drawerOpen} aria-controls={sidebarId} onClick={() => setDrawerOpen(true)}>
              <Menu size={20} aria-hidden="true" />
            </button>
            <button type="button" className="wb-icon-button wb-topbar__desktop-toggle"
              aria-label={navCollapsed ? "展开主导航" : "收起主导航"} aria-expanded={!navCollapsed} aria-controls={sidebarId}
              onClick={() => setNavCollapsed((value) => !value)}>
              {navCollapsed ? <PanelLeftOpen size={19} aria-hidden="true" /> : <PanelLeftClose size={19} aria-hidden="true" />}
            </button>
            <span className="wb-topbar__root">控制台</span>
            <ChevronRight className="wb-topbar__root" size={13} aria-hidden="true" />
            {currentPath === "/admin" ? <h1 className="wb-topbar__title">{title}</h1> : <span className="wb-topbar__title">{title}</span>}
          </div>
          <div className="wb-topbar__actions">
            <NavLink to="/admin/profile" className="wb-avatar" aria-label="个人详情" title="个人详情">{avatar}</NavLink>
            <button type="button" className="wb-icon-button" aria-label="退出登录" title="退出登录" disabled={blocked}
              onClick={() => void signOut()}><LogOut size={18} aria-hidden="true" /></button>
          </div>
        </header>
        <main id="main-content" ref={main} className="wb-main" tabIndex={-1}>{children}</main>
      </div>
    </div>
  );
}

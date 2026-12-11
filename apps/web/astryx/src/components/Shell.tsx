import { RetryNotice } from './RetryNotice';
import { Bell, Building2, ChevronDown, ChevronRight, LayoutGrid, LogOut, Menu, PanelLeftClose, PanelLeftOpen, X } from 'lucide-react';
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { Link, NavLink, Outlet, useLocation, useNavigate } from 'react-router-dom';
import { useDirectory } from '../data/store';
import { useWorkspaceDraftState } from '../data/workspaceDrafts';
import { Action, Avatar } from './ui';
import { personalProfilePath } from '../access/returnPath';
import { enterpriseSetupPath } from '../access/identity';
import { systemAdmin } from '../rbac/authorization';

import { integrationTabScope, menuTree, navIcon } from '../navigation';
import type { NavItem } from '../navigation';

function NavBranch({ node, close, showEnterpriseSetup, activeIntegration, activeTrail, nested = false }: {
  node: NavItem; close: () => void; showEnterpriseSetup: boolean; activeIntegration?: string; activeTrail: ReadonlySet<string>; nested?: boolean;
}) {
  const { rule, children } = node;
  const groupId = useId();
  const [expanded, setExpanded] = useState(true);
  const Icon = navIcon(rule.icon);
  const active = rule.id === activeIntegration;
  const isDirectoryGroup = rule.type === 'directory' && !(node.integrationDirectory && node.directoryLink);
  const showEnterpriseLink = showEnterpriseSetup && rule.id === 'group.organization';
  const canExpand = children.length > 0 || showEnterpriseLink;
  const hasLink = rule.type !== 'directory' || !!node.directoryLink;
  const groupActive = !expanded && activeTrail.has(rule.id);
  const Chevron = expanded ? ChevronDown : ChevronRight;
  const toggle = canExpand && <button type="button" className={hasLink ? 'nav-branch-toggle' : 'nav-group nav-group-toggle'}
    aria-label={(expanded ? '收起' : '展开') + rule.title} aria-expanded={expanded} aria-controls={groupId}
    aria-description={groupActive ? '包含当前页面' : undefined} data-current={groupActive || undefined}
    onClick={() => setExpanded(value => !value)}>
    {!hasLink && <span>{rule.title}</span>}<Chevron size={16} aria-hidden="true" />
  </button>;
  const entry = rule.type === 'directory' ? (node.directoryLink
    ? node.integrationDirectory
      ? <Link className={active ? 'nav active' : 'nav'} aria-current={active ? 'page' : undefined}
        to={node.directoryLink} onClick={close}><Icon size={18} aria-hidden="true" /><span>{rule.title}</span></Link>
      : <NavLink className="nav-group directory-link" to={node.directoryLink} onClick={close}>{rule.title}</NavLink>
    : null) :
    <NavLink className="nav" to={rule.path!} end onClick={close}><Icon size={18} aria-hidden="true" /><span>{rule.title}</span></NavLink>;
  return <div className={isDirectoryGroup ? nested ? 'nav-section nav-subsection' : 'nav-section' : undefined}>
    {hasLink && canExpand ? <div className="nav-heading-row">{entry}{toggle}</div> : entry ?? toggle}
    {canExpand && <div className="nav-children" id={groupId} hidden={!expanded}>
      {children.map(child => <NavBranch key={child.rule.id} node={child} close={close} showEnterpriseSetup={showEnterpriseSetup}
        activeIntegration={activeIntegration} activeTrail={activeTrail} nested />)}
      {showEnterpriseLink && <NavLink className="nav" to={enterpriseSetupPath} end onClick={close}>
        <Building2 size={18} aria-hidden="true" /><span>企业登录设置</span>
      </NavLink>}
    </div>}
  </div>;
}

export function Shell() {
  const { pathname } = useLocation();
  const [navOpen, setNavOpen] = useState(false);
  const [navCollapsed, setNavCollapsed] = useState(false);
  const menuButton = useRef<HTMLButtonElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  const sidebar = useRef<HTMLElement>(null);
  const main = useRef<HTMLElement>(null);
  const returnFocus = useRef<'menu' | 'main'>(undefined);
  const [logoutError, setLogoutError] = useState<unknown>();
  const { account, can, catalog, enterpriseMode, logout, storageWarning } = useDirectory();
  const drafts = useWorkspaceDraftState();
  const navigate = useNavigate();
  const items = menuTree(catalog, can, { includeIntegrationTabs: false });
  const normalizedPath = pathname.replace(/\/$/, '') || '/';
  const profilePath = personalProfilePath(catalog);
  const currentRule = catalog.rules.find(item => item.path === normalizedPath);
  const activeTrail = new Set<string>();
  for (let rule = currentRule; rule && !activeTrail.has(rule.id); rule = catalog.rules.find(item => item.id === rule?.parentId)) {
    activeTrail.add(rule.id);
  }
  if (normalizedPath === enterpriseSetupPath) activeTrail.add('group.organization');
  const activeIntegration = currentRule && integrationTabScope(currentRule, catalog);
  const integrationTitle = catalog.rules.find(item => item.id === activeIntegration)?.title;
  const enterpriseTitle = enterpriseMode ? '企业登录设置' : '初始化企业登录';
  const top = normalizedPath === profilePath ? '个人详情' : normalizedPath === enterpriseSetupPath ? enterpriseTitle
    : integrationTitle ?? currentRule?.title ?? '页面未找到';

  useEffect(() => { document.title = `${top} · 管理控制台`; }, [top]);
  useLayoutEffect(() => {
    if (navOpen) closeButton.current?.focus();
    else if (returnFocus.current) {
      const target = returnFocus.current === 'menu' ? menuButton.current : main.current;
      returnFocus.current = undefined;
      target?.focus({ preventScroll: true });
    }
  }, [navOpen]);
  useEffect(() => {
    const mobile = window.matchMedia('(max-width: 850px)');
    const resize = () => {
      if (mobile.matches || !navOpen) return;
      returnFocus.current = 'main';
      setNavOpen(false);
    };
    mobile.addEventListener('change', resize);
    return () => mobile.removeEventListener('change', resize);
  }, [navOpen]);

  async function signOut() {
    setLogoutError(undefined);
    try {
      await logout();
      navigate('/login', { replace: true });
    } catch (cause) { setLogoutError(cause); }
  }

  function closeNavigation(focus: 'menu' | 'main') {
    if (!navOpen) return;
    returnFocus.current = focus;
    setNavOpen(false);
  }

  if (!account) return null;
  return <div className={navCollapsed ? 'app-shell nav-collapsed' : 'app-shell'} onKeyDown={event => {
    if (event.key === 'Escape' && navOpen) closeNavigation('menu');
  }}>
    <a className="skip-link" href="#main-content" inert={navOpen}>跳到主内容</a>
    {navOpen && <button className="nav-veil" tabIndex={-1} aria-hidden="true" onClick={() => closeNavigation('menu')} />}
    <aside ref={sidebar} id="sidebar" className={navOpen ? 'sidebar open' : 'sidebar'} role={navOpen ? 'dialog' : undefined}
      aria-modal={navOpen || undefined} aria-label={navOpen ? '导航菜单' : undefined} onKeyDown={event => {
        if (!navOpen || event.key !== 'Tab') return;
        const first = closeButton.current;
        const last = Array.from(sidebar.current?.querySelectorAll<HTMLElement>('nav :is(a[href], button:not(:disabled))') ?? [])
          .filter(element => !element.closest('[hidden]')).at(-1) ?? first;
        const edge = event.shiftKey ? first : last;
        if (event.target !== edge) return;
        event.preventDefault();
        (event.shiftKey ? last : first)?.focus();
      }}>
      <div className="brand">
        <div className="brand-icon"><LayoutGrid size={19} /></div>
        <div><b>管理控制台</b><small>默认工作空间</small></div>
        <Action ref={closeButton} className="close-nav" label="关闭导航" isIconOnly variant="ghost" icon={<X size={18} />} onClick={() => closeNavigation('menu')} />
      </div>
      <nav aria-label="主导航">
        {items.map(node => <NavBranch key={node.rule.id} node={node} close={() => closeNavigation('main')}
          showEnterpriseSetup={systemAdmin(account.role)} activeIntegration={activeIntegration} activeTrail={activeTrail} />)}
      </nav>
      <div className="account"><Avatar name={account.user.name} tone={account.user.tone} /><div><b>{account.user.name}</b><small>{account.role.name}</small></div></div>
    </aside>
    <div className="main-area" inert={navOpen}>
      <header className="topbar">
        <div className="crumb">
          <Action ref={menuButton} label="打开导航" className="mobile-trigger" variant="ghost" isIconOnly icon={<Menu size={20} />}
            aria-expanded={navOpen} aria-controls="sidebar" onClick={() => setNavOpen(true)} />
          <Action label={navCollapsed ? '展开主导航' : '收起主导航'} className="desktop-nav-trigger" variant="ghost" isIconOnly
            icon={navCollapsed ? <PanelLeftOpen size={19} aria-hidden="true" /> : <PanelLeftClose size={19} aria-hidden="true" />}
            aria-expanded={!navCollapsed} aria-controls="sidebar" onClick={() => setNavCollapsed(value => !value)} />
          <span className="crumb-root">控制台</span><ChevronRight className="crumb-root" size={13} aria-hidden="true" />
          <h1 className="crumb-title">{top}</h1>
        </div>
        <div className="right-top">
          <span className="demo">示例数据</span>
          <details className="notices"><summary aria-label="查看通知"><Bell size={18} aria-hidden="true" /></summary>
            <div className="notice-popover"><b>通知</b><p>暂无新通知</p></div>
          </details>
          <NavLink to={profilePath} className="profile-trigger" aria-label="个人详情" title="个人详情">
            <Avatar name={account.user.name} tone={account.user.tone} />
          </NavLink>
          <RetryNotice error={logoutError} onRetry={signOut} />
          <Action label="退出登录" isIconOnly variant="ghost" icon={<LogOut size={17} />} onClick={() => void signOut()} />
        </div>
      </header>
      <main ref={main} id="main-content" className="body" tabIndex={-1}>
        {storageWarning && <p className="storage-warning" role="status">浏览器存储不可用，本次修改仅在当前页面有效。</p>}
        <Outlet context={drafts} />
      </main>
    </div>
  </div>;
}

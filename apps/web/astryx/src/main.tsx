import { PageRead } from './rbac/PageRead';
import { lazy, StrictMode, Suspense } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter, Link, Navigate, Route, Routes, useLocation } from 'react-router-dom';
import { InternationalizationProvider } from '@astryxdesign/core/i18n';
import { Theme } from '@astryxdesign/core/theme';
import { neutralTheme } from '@astryxdesign/theme-neutral/built';
import '@astryxdesign/core/reset.css';
import '@astryxdesign/core/astryx.css';
import '@astryxdesign/theme-neutral/theme.css';
import { Shell } from './components/Shell';
import { IconAction } from './components/ui';
import { DirectoryProvider, useDirectory } from './data/store';

import { Login } from './pages/Login';
import { pages, firstPage, hasPageGrant, canReadPage, directoryDestination } from './navigation';
import { pageDefinition } from './rbac/authorization';
import { personalProfilePath } from './access/returnPath';
import { enterpriseSetupPath } from './access/identity';
import type { Rule } from './rbac/catalog';
import type { ReactNode } from 'react';
import './styles.css';

const PersonalProfile = lazy(() => import('./pages/PersonalProfile').then(m => ({ default: m.PersonalProfile })));
const EnterpriseSetupPage = lazy(() => import('./access/EnterpriseSetupPage').then(m => ({ default: m.EnterpriseSetupPage })));
const EnterpriseStart = lazy(() => import('./access/pages').then(m => ({ default: m.EnterpriseStart })));
const EnterpriseCallback = lazy(() => import('./access/pages').then(m => ({ default: m.EnterpriseCallback })));
const ApplyPage = lazy(() => import('./access/pages').then(m => ({ default: m.ApplyPage })));
const StatusPage = lazy(() => import('./access/pages').then(m => ({ default: m.StatusPage })));
const TotpPage = lazy(() => import('./access/pages').then(m => ({ default: m.TotpPage })));

function PrivateLayout() {
  const { account } = useDirectory();
  const location = useLocation();
  if (!account) return <Navigate replace to="/login" state={{ from: location.pathname + location.search + location.hash }} />;
  return <Shell key={account.user.id} />;
}

function ProtectedPage({ rule, children }: { rule: Rule; children: ReactNode }) {
  const { can, canApi, catalog } = useDirectory();
  const definition = pageDefinition(rule, catalog);
  const allowed = hasPageGrant(rule, can, catalog);
  if (allowed && definition && canReadPage(definition.component, definition.readApi, canApi)) {
    if (['dashboard','users','permissions'].includes(definition.component)) {
      return <PageRead key={rule.id} ruleId={rule.id}>{children}</PageRead>;
    }
    return children;
  }
  const landing = firstPage(catalog, can, canApi);
  return <section className="panel empty"><small>403</small><h2>无权访问</h2>
    <p>{allowed ? '当前角色缺少此页面的读取接口权限，或接口已停用。' : landing ? '当前角色缺少访问此页面所需的权限。' : '当前账号尚未获授工作区权限，请联系管理员分配角色。'}</p>
    {landing && <Link to={landing}>返回可访问的页面</Link>}
  </section>;
}

function DirectoryRedirect({ rule }: { rule: Rule }) {
  const { catalog, can } = useDirectory();
  const target = directoryDestination(catalog, rule, can);
  if (!target?.path) {
    return <section className="panel empty"><small>403</small><h2>无权访问</h2></section>;
  }
  return <Navigate replace to={target.path} />;
}

function WorkspaceRoutes() {
  const {catalog} = useDirectory();
  return <Routes>
    <Route path="/login" element={<Login />} />
    <Route path="/enterprise" element={<EnterpriseStart />} />
    <Route path="/login/callback" element={<EnterpriseCallback />} />
    <Route path="/access/apply" element={<ApplyPage />} />
    <Route path="/access/status" element={<StatusPage />} />
    <Route path="/security/totp/setup" element={<TotpPage />} />
    <Route path="/security/totp/verify" element={<TotpPage />} />
    <Route element={<PrivateLayout />}>
      <Route path={personalProfilePath(catalog)} element={<PersonalProfile />} />
      <Route path={enterpriseSetupPath} element={<EnterpriseSetupPage />} />
      {catalog.rules.map(rule => {
        if (!rule.path) return null;
        if (rule.type === 'directory') return <Route key={rule.id} path={rule.path} element={<DirectoryRedirect rule={rule}/>}/>;
        const definition = pageDefinition(rule, catalog);
        if (!definition) return null;
        const Page = pages[definition.component];
        return <Route key={rule.id} path={rule.path} element={<ProtectedPage rule={rule}><Page /></ProtectedPage>} />;
      })}
      <Route path="*" element={<div className="panel empty"><p>链接可能已变更，请从侧栏选择要访问的功能。</p>
        <Link to="/">回到工作台</Link></div>} />
    </Route>
  </Routes>;
}

const target = document.getElementById('root');
if (!target) throw new Error('Missing root element');

const root = createRoot(target);
root.render(<p className="loading-view" role="status">正在连接 Mock 接口…</p>);

function renderWorkspace() {
  root.render(<StrictMode>
    <Theme theme={neutralTheme} mode="light">
      <InternationalizationProvider locale="zh-CN" overrides={{ 'zh-CN': { '@astryx.field.required': '必填' } }}>
        <DirectoryProvider>
          <BrowserRouter>
            <Suspense fallback={<p className="loading-view" role="status">正在加载页面…</p>}>
              <WorkspaceRoutes />
            </Suspense>
          </BrowserRouter>
        </DirectoryProvider>
      </InternationalizationProvider>
    </Theme>
  </StrictMode>);
}

async function connect() {
  try {
    const { startMock } = await import('./mock/start');
    await startMock();
    renderWorkspace();
  } catch (cause) {
    root.render(<Theme theme={neutralTheme} mode="light"><main className="panel empty"><h1>Mock 接口未能启动</h1>
      <p role="alert">{cause instanceof Error ? cause.message : String(cause)}</p>
      <IconAction kind="refresh" label="重新加载" onClick={() => window.location.reload()} />
    </main></Theme>);
  }
}
void connect();

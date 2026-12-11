import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronDown, ChevronLeft, ChevronRight, Eye, Pencil, RefreshCw, RotateCcw } from "lucide-react";
import { useState } from "react";
import { resolveAdminNavigation, type ResolvedAdminNavItem } from "../adminNavigation";
import { api } from "../api";
import { ApiError } from "../api/errors";
import { listApiResources } from "../api/catalog";
import { listMenuRules, type AdminMenuPath } from "../api/menuRules";
import type { PermissionInfo } from "../api/types";
import { useMenuRules, useMenuRulesKey } from "../auth/menuRules";
import { useRateLimit } from "../auth/ratelimit";
import { useSessionQueryKey } from "../auth/queryKeys";
import { hasPermission, useSession } from "../auth/session";
import { Button } from "../components/Button";
import { EmptyState } from "../components/EmptyState";
import { ListState } from "../components/ListState";
import { PageHeader } from "../components/PageHeader";
import { RateLimitNotice } from "../components/RateLimitNotice";
import type { ApiResourceItem, ListMenuRulesResponse, MenuRuleItem } from "../generated";
import { useAllPages } from "../lib/useAllPages";
import { OperationDrawer } from "./integrations/OperationDrawer";
import { MenuRuleEditor } from "./MenuRuleEditor";
import "./integrations/operations.css";
import "./catalog.css";
import "./menu-rules.css";

type MenuRuleRow =
  | { kind: "directory"; label: string; order: number; total: number }
  | { kind: "menu"; item: ResolvedAdminNavItem; parent: string };

function MenuRulePagination({ total, page, pageSize, pages, changePage, changePageSize, pending }: {
  total: number;
  page: number;
  pageSize: number;
  pages: number;
  changePage: (next: number) => void;
  changePageSize: (size: number) => void;
  pending: boolean;
}) {
  const choices = [...new Set([1, Math.max(1, page - 1), page, Math.min(pages, page + 1), pages])]
    .sort((first, second) => first - second);
  const first = (page - 1) * pageSize + 1;
  const last = Math.min(page * pageSize, total);
  return (
    <nav className="pagination" aria-label="规则清单分页">
      <span aria-live="polite">{total > 0 ? "第 " + first + "–" + last + " 条，共 " + total + " 条" : "共 0 条"}</span>
      <div className="pager">
        <select className="pagination-size" aria-label="每页条数" value={pageSize} disabled={pending}
          onChange={(event) => changePageSize(Number(event.target.value))}>
          {[10, 20, 50].map((size) => <option key={size} value={size}>每页 {size} 条</option>)}
        </select>
        <div className="page-buttons">
          <Button variant="ghost" className="wb-menu-icon" aria-label="上一页" disabled={pending || page === 1}
            onClick={() => changePage(page - 1)}><ChevronLeft size={16} aria-hidden="true" /></Button>
          {choices.map((choice, index) => (
            <span className="page-slot" key={choice}>
              {index > 0 && choice - choices[index - 1] > 1 ? <span aria-hidden="true">…</span> : null}
              <button type="button" className="page-number" aria-label={"第 " + choice + " 页"}
                aria-current={choice === page ? "page" : undefined} disabled={pending} onClick={() => changePage(choice)}>{choice}</button>
            </span>
          ))}
          <Button variant="ghost" className="wb-menu-icon" aria-label="下一页" disabled={pending || page === pages}
            onClick={() => changePage(page + 1)}><ChevronRight size={16} aria-hidden="true" /></Button>
        </div>
      </div>
    </nav>
  );
}

function MenuRuleTable({ rows, filtering, collapsed, toggle, select, editable }: {
  rows: MenuRuleRow[];
  filtering: boolean;
  collapsed: ReadonlySet<string>;
  toggle: (name: string) => void;
  select: (path: AdminMenuPath) => void;
  editable: boolean;
}) {
  const groupsOnPage = new Set(rows.flatMap((row) => row.kind === "directory" ? [row.label] : []));
  const ActionIcon = editable ? Pencil : Eye;
  return (
    <table className="wb-menu-catalog__table" role="table" aria-label="菜单规则树">
      <thead role="rowgroup"><tr role="row">
        <th role="columnheader" scope="col">名称 / 标识</th><th role="columnheader" scope="col">类型 / 权重</th>
        <th role="columnheader" scope="col">导航权限</th><th role="columnheader" scope="col">显示状态</th><th role="columnheader" scope="col">操作</th>
      </tr></thead>
      <tbody role="rowgroup">
        {rows.map((row) => {
          if (row.kind === "directory") {
            const open = !filtering && !collapsed.has(row.label);
            return (
              <tr role="row" key={row.label} data-branch={filtering ? undefined : open ? "open" : "closed"}>
                <td role="cell">
                  {filtering ? <div className="wb-menu-catalog__title"><b>{row.label}</b></div> : (
                    <button type="button" className="wb-menu-catalog__title wb-menu-catalog__toggle" aria-expanded={open}
                      aria-label={(open ? "收起" : "展开") + row.label} onClick={() => toggle(row.label)}>
                      <span className="wb-menu-catalog__arrow">{open ? <ChevronDown size={15} aria-hidden="true" /> : <ChevronRight size={15} aria-hidden="true" />}</span>
                      <b>{row.label}</b><span className="wb-menu-catalog__branch-state">{open ? "已展开" : "展开"} {row.total} 项</span>
                    </button>
                  )}
                </td>
                <td role="cell" data-label="类型 / 权重">目录 · {row.order}</td>
                <td role="cell" data-label="导航权限">—</td><td role="cell" data-label="显示状态">—</td><td role="cell" />
              </tr>
            );
          }
          const { item, parent } = row;
          const hidden = item.override?.hidden === true;
          return (
            <tr role="row" key={item.to}>
              <td role="cell">
                <div className="wb-menu-catalog__rule-name" data-child={!filtering || undefined}>
                  <div className="wb-menu-catalog__title"><b>{item.label}</b></div>
                  <code>{item.to}</code>
                  {filtering || !groupsOnPage.has(parent) ? <small>上级：{parent}</small> : null}
                </div>
              </td>
              <td role="cell" data-label="类型 / 权重">菜单 · {item.override?.sortOrder ?? item.builtinOrder}</td>
              <td role="cell" data-label="导航权限"><span>{item.permissions?.join(" / ") ?? "有效登录会话"}</span></td>
              <td role="cell" data-label="显示状态"><span className="wb-menu-catalog__badge" data-visible={!hidden || undefined}>{hidden ? "隐藏" : "显示"}</span></td>
              <td role="cell" className="wb-menu-catalog__row-actions">
                <Button variant="ghost" className="wb-menu-icon" aria-label={"查看" + item.label + "规则"}
                  title={editable ? "编辑规则" : "查看规则"} onClick={() => select(item.to)}><ActionIcon size={16} aria-hidden="true" /></Button>
              </td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

export function MenuRules() {
  const { session } = useSession();
  const { blocked } = useRateLimit();
  const queryClient = useQueryClient();
  const menuKey = useMenuRulesKey();
  const menu = useMenuRules();
  const editable = hasPermission(session, "role:permission:write");
  const permissionsKey = useSessionQueryKey(["permissions"]);
  const permissions = useAllPages<PermissionInfo>(permissionsKey,
    (token, size, manual) => api.listPermissions(token, size, { manual }));
  const labels = new Map(permissions.data?.map(({ code, name }) => [code, name]));
  const [query, setQuery] = useState("");
  const [type, setType] = useState("");
  const [visibility, setVisibility] = useState("");
  const [requestedPage, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(10);
  const [selectedPath, setSelected] = useState<AdminMenuPath>();
  const [notice, setNotice] = useState("");
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());
  const term = query.trim().toLowerCase();
  const filtering = Boolean(term || type || visibility);
  const resolved = resolveAdminNavigation(menu.data?.items ?? []);
  const selected = resolved.flatMap(({ items }) => items).find(({ to }) => to === selectedPath);
  const matching = (value: string) => value.toLowerCase().includes(term);
  const entries = resolved.flatMap<MenuRuleRow>(({ label, items }, index) => {
    const entries: MenuRuleRow[] = [];
    if (type !== "menu" && !visibility && matching(label)) {
      entries.push({ kind: "directory", label, order: (index + 1) * 10, total: items.length });
    }
    if (type !== "directory" && (filtering || !collapsed.has(label))) {
      for (const item of items) {
        const hidden = item.override?.hidden === true;
        if (visibility && hidden !== (visibility === "hidden")) continue;
        if ([label, item.label, item.defaultTitle, item.to, ...(item.permissions ?? [])].some(matching)) {
          entries.push({ kind: "menu", item, parent: label });
        }
      }
    }
    return entries;
  });
  const total = entries.length;
  const pages = Math.max(1, Math.ceil(total / pageSize));
  const page = Math.min(requestedPage, pages);
  const rows = entries.slice((page - 1) * pageSize, page * pageSize);
  const canDisplay = !selected?.override?.hidden
    && (!selected?.permissions || selected.permissions.some((grant) => hasPermission(session, grant)));

  async function refresh() {
    await queryClient.fetchQuery({ queryKey: menuKey, queryFn: () => listMenuRules({ manual: true }), staleTime: 0 });
  }

  function refreshPanel() {
    setNotice("");
    void (permissions.error ? permissions.refetchManual() : refresh()).catch(() => {});
  }

  async function accept(updated: MenuRuleItem) {
    await queryClient.cancelQueries({ queryKey: menuKey, exact: true });
    queryClient.setQueryData<ListMenuRulesResponse>(menuKey, (current) => ({
      items: [...(current?.items ?? []).filter(({ path }) => path !== updated.path), updated],
    }));
    const parent = resolved.find(({ items }) => items.some(({ to }) => to === updated.path));
    if (parent) setCollapsed((current) => new Set([...current].filter((label) => label !== parent.label)));
    setNotice("菜单规则已保存。");
    setSelected(undefined);
  }

  function toggle(label: string) {
    setCollapsed((current) => {
      const next = new Set(current);
      if (next.has(label)) next.delete(label);
      else next.add(label);
      return next;
    });
  }

  function resetFilters() {
    setQuery("");
    setType("");
    setVisibility("");
    setPage(1);
  }

  const details = selected ? (
    <dl className="wb-menu-details">
      <dt>页面路径</dt><dd><code>{selected.to}</code></dd>
      <dt>当前账号的导航</dt><dd>{canDisplay ? "显示" : "隐藏"}</dd>
      <dt>显示条件</dt>
      <dd>{selected.permissions ? (
        <>
          <p>{selected.permissions.length > 1 ? "拥有以下任一权限" : "拥有以下权限"}</p>
          <ul>{selected.permissions.map((grant) => (
            <li key={grant}>{labels.has(grant) ? <span>{labels.get(grant)}</span> : null} <code>{grant}</code></li>
          ))}</ul>
        </>
      ) : "有效登录会话"}</dd>
    </dl>
  ) : null;

  return (
    <>
      <h1 className="sr-only">菜单规则</h1>
      <ListState loading={permissions.isLoading || menu.isLoading} error={permissions.error || (!menu.data && menu.error) || null} onRetry={refreshPanel}>
        <section className="wb-menu-catalog" aria-label="规则清单">
          <div className="wb-menu-catalog__toolbar">
            <label className="wb-menu-catalog__search">
              <span className="sr-only">搜索菜单规则</span>
              <input type="search" value={query} placeholder="搜索名称、标识或路由"
                onChange={(event) => { setQuery(event.target.value); setPage(1); }} />
            </label>
            <select aria-label="筛选规则类型" value={type} onChange={(event) => { setType(event.target.value); setPage(1); }}>
              <option value="">全部类型</option><option value="directory">目录</option><option value="menu">菜单</option>
            </select>
            <details className="wb-menu-catalog__advanced">
              <summary><ChevronDown size={15} aria-hidden="true" />高级筛选{visibility ? <span className="wb-menu-catalog__badge">1 项</span> : null}</summary>
              <select aria-label="筛选显示状态" value={visibility} onChange={(event) => { setVisibility(event.target.value); setPage(1); }}>
                <option value="">全部状态</option><option value="shown">显示</option><option value="hidden">隐藏</option>
              </select>
            </details>
            {filtering ? <Button variant="ghost" className="wb-menu-icon" aria-label="重置筛选" title="重置筛选" onClick={resetFilters}>
              <RotateCcw size={16} aria-hidden="true" />
            </Button> : null}
            <div className="wb-menu-catalog__toolbar-actions" role="group" aria-label="面板操作">
              <Button variant="secondary" className="wb-menu-icon" aria-label="重新读取规则" title="重新读取规则"
                disabled={blocked} loading={menu.isFetching} onClick={refreshPanel}><RefreshCw size={16} aria-hidden="true" /></Button>
            </div>
          </div>
          {notice ? <p role="status" className="wb-menu-catalog__notice">{notice}</p> : null}
          {menu.data && menu.error ? (
            menu.error instanceof ApiError && menu.error.isRateLimited()
              ? <div className="wb-menu-catalog__notice"><RateLimitNotice error={menu.error} onRetry={refreshPanel} /></div>
              : <p className="wb-menu-catalog__notice" role="alert">读取菜单规则失败，请重试。</p>
          ) : null}
          {rows.length ? <MenuRuleTable rows={rows} filtering={filtering} collapsed={collapsed} toggle={toggle} select={setSelected} editable={editable} />
            : <EmptyState title="没有匹配的菜单规则" />}
          <MenuRulePagination total={total} page={page} pageSize={pageSize} pages={pages} changePage={setPage}
            changePageSize={(size) => { setPageSize(size); setPage(1); }} pending={menu.isFetching} />
        </section>
        {selected && (editable ? (
          <MenuRuleEditor key={selected.to} item={selected} refresh={refresh} saved={accept} close={() => setSelected(undefined)} details={details} />
        ) : (
          <OperationDrawer className="wb-menu-drawer" title={selected.label} subtitle={selected.to} onClose={() => setSelected(undefined)}
            footer={<Button variant="secondary" onClick={() => setSelected(undefined)}>关闭</Button>}>
            {details}
          </OperationDrawer>
        ))}
      </ListState>
    </>
  );
}

export function ApiResources() {
  const queryClient = useQueryClient();
  const queryKey = useSessionQueryKey(["api-resources"]);
  const query = useQuery({ queryKey, queryFn: () => listApiResources(), retry: false });
  const [search, setSearch] = useState("");
  const [method, setMethod] = useState("");
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(10);
  const [selectedRpc, setSelectedRpc] = useState<string>();
  const needle = search.trim().toLowerCase();
  const items = query.data?.items ?? [];
  const filtered = items.filter((item) => (!method || item.jsonMethod === method) &&
    [item.rpc, item.jsonPath, item.protobufPath].some((value) => value.toLowerCase().includes(needle)));
  const lastPage = Math.max(1, Math.ceil(filtered.length / pageSize));
  const current = Math.min(page, lastPage);
  const first = (current - 1) * pageSize;
  const visible = filtered.slice(first, first + pageSize);
  const selected = items.find(({ rpc }) => rpc === selectedRpc);

  function retry() {
    void queryClient.fetchQuery({ queryKey, queryFn: () => listApiResources({ manual: true }), staleTime: 0 }).catch(() => {});
  }

  return (
    <>
      <PageHeader title="API 资源" subtitle="查看服务端注册的接口及传输路径。调用权限由各接口校验。" />
      <ListState loading={query.isLoading} error={query.error} onRetry={retry}>
        <section className="card wb-catalog">
          <div className="wearbase-operations-toolbar">
            <input className="input" aria-label="搜索 API" placeholder="搜索接口或路径" type="search" value={search}
              onChange={(event) => { setSearch(event.target.value); setPage(1); }} />
            <select className="select" aria-label="HTTP 方法" value={method}
              onChange={(event) => { setMethod(event.target.value); setPage(1); }}>
              <option value="">全部 HTTP 方法</option><option>GET</option><option>POST</option>
            </select>
          </div>
          {visible.length > 0 ? (
            <table className="wearbase-operations-table wb-catalog__table" role="table" aria-label="API 资源">
              <thead role="rowgroup"><tr role="row"><th scope="col" role="columnheader">RPC</th><th scope="col" role="columnheader">JSON 方法</th>
                <th scope="col" role="columnheader">JSON 路径</th><th scope="col" role="columnheader">操作</th></tr></thead>
              <tbody role="rowgroup">{visible.map((item) => (
                <tr key={item.rpc} role="row">
                  <th scope="row" role="rowheader"><code>{item.rpc}</code></th>
                  <td data-label="JSON 方法" role="cell">{item.jsonMethod}</td>
                  <td data-label="JSON 路径" role="cell"><code>{item.jsonPath}</code></td>
                  <td role="cell"><Button variant="ghost" className="wearbase-operation-icon" aria-label={"查看 " + item.rpc}
                    title="查看接口" onClick={() => setSelectedRpc(item.rpc)}><Eye size={16} aria-hidden="true" /></Button></td>
                </tr>
              ))}</tbody>
            </table>
          ) : <EmptyState title={items.length ? "没有匹配的 API" : "服务端未返回 API 资源"} />}
          {filtered.length > 0 ? (
            <nav className="wearbase-operations-pager" aria-label="API 资源分页">
              <span aria-live="polite">第 {first + 1} 至 {Math.min(first + pageSize, filtered.length)} 条，共 {filtered.length} 条</span>
              <div>
                <select className="select" aria-label="每页条数" value={pageSize}
                  onChange={(event) => { setPageSize(Number(event.target.value)); setPage(1); }}>
                  {[10, 20, 50].map((size) => <option key={size} value={size}>每页 {size} 条</option>)}
                </select>
                <Button variant="ghost" className="wearbase-operation-icon" aria-label="上一页" disabled={current === 1}
                  onClick={() => setPage(current - 1)}><ChevronLeft size={16} aria-hidden="true" /></Button>
                <Button variant="ghost" className="wearbase-operation-icon" aria-label="下一页" disabled={current === lastPage}
                  onClick={() => setPage(current + 1)}><ChevronRight size={16} aria-hidden="true" /></Button>
              </div>
            </nav>
          ) : null}
        </section>
        {selected ? <ApiResourceDetails item={selected} close={() => setSelectedRpc(undefined)} /> : null}
      </ListState>
    </>
  );
}

function ApiResourceDetails({ item, close }: { item: ApiResourceItem; close: () => void }) {
  return (
    <OperationDrawer title={item.rpc} onClose={close}>
      <dl className="wb-catalog__details">
        <dt>HTTP JSON · {item.jsonMethod}</dt><dd><code>{item.jsonPath}</code></dd>
        <dt>HTTP Protobuf · POST</dt><dd><code>{item.protobufPath}</code></dd>
        {item.roleScoped !== undefined ? (
          <>
            <dt>角色接口范围</dt>
            <dd>{item.roleScoped ? "可在角色权限中配置" : "由该接口的固定规则决定"}</dd>
          </>
        ) : null}
      </dl>
    </OperationDrawer>
  );
}

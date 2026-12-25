import { Button as AstryxButton } from "@astryxdesign/core/Button";
import { TextInput } from "@astryxdesign/core/TextInput";
import { ChevronLeft, ChevronRight, Eye, RotateCcw, Search } from "lucide-react";
import { useState } from "react";
import { api } from "../api";
import type { PermissionInfo } from "../api/types";
import { useSessionQueryKey } from "../auth/queryKeys";
import { ListState } from "../components/ListState";
import { useAllPages } from "../lib/useAllPages";
import { OperationDrawer } from "./integrations/OperationDrawer";
import "./integrations/operations.css";
import "./permissions.css";

const pageSizes = [10, 20, 50];

const permissionMenus = [
  { menu: "用户管理", directory: "系统管理", permissions: [
    ["user:read", "页面访问", "查看成员资料、状态和角色。"],
    ["user:manage", "内置操作", "更新成员的姓名、部门和账号状态。"],
    ["user:role:assign", "内置操作", "为成员分配获准授予的角色。"],
  ] },
  { menu: "部门管理", directory: "系统管理", permissions: [
    ["department:manage", "内置操作", "维护部门目录和上下级关系。"],
  ] },
  { menu: "存储配置", directory: "系统管理", permissions: [
    ["storage:configure", "内置操作", "管理存储桶、命名位置和存储连接配置。"],
    ["storage:test", "内置操作", "通过已有诊断入口测试对象存储。"],
    ["storage:read", "页面访问", "查看存储目录和测试结果。"],
  ] },
  { menu: "短信配置", directory: "系统管理", permissions: [
    ["notification:configure", "内置操作", "管理通知通道的连接配置。"],
    ["notification:template", "内置操作", "管理短信模板和验证码场景。"],
    ["notification:test", "内置操作", "测试通知投递和验证码场景。"],
    ["notification:read", "页面访问", "查看通知投递和测试结果。"],
  ] },
  { menu: "角色权限", directory: "系统管理", permissions: [
    ["role:read", "页面访问", "查看角色及其权限。"],
    ["role:permission:write", "内置操作", "修改角色权限和获准管理的菜单规则。"],
  ] },
  { menu: "权限字典", directory: "系统管理", permissions: [
    ["permission:read", "页面访问", "查看权限字典、菜单规则和 API 资源。"],
  ] },
  { menu: "申请审批", directory: "系统管理", permissions: [
    ["access:review", "内置操作", "查看并办理开通申请。"],
  ] },
  { menu: "审计记录", directory: "安全运营", permissions: [
    ["audit:read", "页面访问", "查询后台操作审计记录和故障事件。"],
  ] },
  { menu: "限流配置", directory: "安全运营", permissions: [
    ["rate-limit:manage", "内置操作", "管理默认、接口和个人请求额度。"],
  ] },
  { menu: "监控总览", directory: "系统监控", permissions: [
    ["observability:dashboard:read", "页面访问", "查看全服务汇总和趋势。"],
  ] },
  { menu: "接口监控", directory: "系统监控", permissions: [
    ["observability:metrics:read", "页面访问", "查看不同调用端的接口排行与指标。"],
  ] },
  { menu: "调用链追踪", directory: "系统监控", permissions: [
    ["observability:traces:read", "页面访问", "检索调用链和已授权的采样节点。"],
  ] },
  { menu: "日志检索", directory: "系统监控", permissions: [
    ["observability:logs:read", "页面访问", "查询结构化脱敏日志。"],
  ] },
  { menu: "PostgreSQL", directory: "系统监控", permissions: [
    ["observability:postgres:read", "页面访问", "查看当前数据库指标。"],
  ] },
  { menu: "Redis", directory: "系统监控", permissions: [
    ["observability:redis:read", "页面访问", "查看共享实例指标。"],
  ] },
  { menu: "告警配置", directory: "系统监控", permissions: [
    ["observability:alerts:read", "页面访问", "查看有权访问的数据源的告警规则与历史。"],
    ["observability:alerts:manage", "内置操作", "试算、修订和停启告警规则。"],
  ] },
  { menu: "登录验证", directory: "安全运营", permissions: [
    ["security:policy:manage", "内置操作", "查看登录验证说明，兼容旧版策略接口。"],
  ] },
];

const permissionDisplay = new Map(permissionMenus.flatMap(({ menu, directory, permissions }, order) =>
  permissions.map(([code, kind, usage]) => [code, { menu, directory, kind, usage, order }] as const),
));
const unknownPermission = { menu: "未关联菜单", directory: "", kind: "", usage: "—", order: permissionMenus.length };

export function Permissions() {
  const key = useSessionQueryKey(["permissions"]);
  const permissionsQuery = useAllPages<PermissionInfo>(
    key,
    (token, size, manual) => api.listPermissions(token, size, { manual }),
  );
  const [query, setQuery] = useState("");
  const [requestedPage, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(pageSizes[0]);
  const [selectedCode, setSelectedCode] = useState<string>();

  const needle = query.trim().toLowerCase();
  const rows = (permissionsQuery.data ?? [])
    .map(permission => ({ ...permission, ...(permissionDisplay.get(permission.code) ?? unknownPermission) }))
    .filter(({ code, name, menu, directory, kind, usage }) =>
      [code, name, menu, directory, kind, usage].some(value => value.toLowerCase().includes(needle)),
    )
    .sort((left, right) => left.order - right.order);
  const total = rows.length;
  const lastPage = Math.max(1, Math.ceil(total / pageSize));
  const page = Math.min(requestedPage, lastPage);
  const start = (page - 1) * pageSize;
  const visible = rows.slice(start, start + pageSize);
  const selected = visible.find(({ code }) => code === selectedCode);
  const pageNumbers = [...new Set([1, Math.max(1, page - 1), page, Math.min(lastPage, page + 1), lastPage])]
    .sort((left, right) => left - right);

  function search(value: string) {
    setQuery(value);
    setPage(1);
  }

  return (
    <>
      <h1 className="sr-only">权限字典</h1>
      <ListState loading={permissionsQuery.isLoading} error={permissionsQuery.error}
        onRetry={() => void permissionsQuery.refetchManual()}>
        <section className="wb-permissions" aria-label="权限清单">
          <div className="wb-permissions__filter">
            <TextInput label="搜索权限" isLabelHidden type="search"
              containerClassName="wb-permissions__search" startIcon={<Search size={15} aria-hidden="true" />}
              size="lg" placeholder="搜索名称、权限码或菜单" value={query} onChange={search} />
          </div>
          {visible.length ? (
            <table className="wb-permissions__table" role="table" aria-label="权限清单">
              <thead role="rowgroup">
                <tr role="row">
                  <th scope="col" role="columnheader">权限名称</th>
                  <th scope="col" role="columnheader">权限码</th>
                  <th scope="col" role="columnheader">所属菜单</th>
                  <th scope="col" role="columnheader">用途</th>
                  <th scope="col" role="columnheader">操作</th>
                </tr>
              </thead>
              <tbody role="rowgroup">
                {visible.map(({ code, name, menu, directory, kind, usage }) => (
                  <tr key={code} role="row" data-selected={selectedCode === code || undefined}>
                    <th scope="row" role="rowheader">
                      <strong>{name}</strong>
                      {kind ? <small>{kind}</small> : null}
                    </th>
                    <td role="cell" data-label="权限码"><code>{code}</code></td>
                    <td role="cell" data-label="所属菜单">
                      <div>{menu}{directory ? <small>{directory}</small> : null}</div>
                    </td>
                    <td role="cell" data-label="用途"><span>{usage}</span></td>
                    <td role="cell" className="wb-permissions__actions">
                      <AstryxButton label={"查看 " + name} tooltip="查看权限详情" variant="ghost" size="sm"
                        isIconOnly className="wb-permissions__icon"
                        icon={<Eye size={16} aria-hidden="true" />} onClick={() => setSelectedCode(code)} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : (
            <div className="wb-permissions__empty">
              <h2>{needle ? "没有匹配的权限" : "暂无权限"}</h2>
              {needle ? <AstryxButton label="清除搜索" tooltip="清除搜索" variant="secondary" isIconOnly
                icon={<RotateCcw size={16} aria-hidden="true" />} onClick={() => search("")} /> : null}
            </div>
          )}
          <nav className="wb-permissions__pagination" aria-label="权限清单分页">
            <span aria-live="polite">{total ? `第 ${start + 1}–${Math.min(start + pageSize, total)} 条，共 ${total} 条` : "共 0 条"}</span>
            <div className="wb-permissions__pager">
              <select aria-label="每页条数" value={pageSize} onChange={event => {
                setPageSize(Number(event.target.value));
                setPage(1);
              }}>
                {pageSizes.map(size => <option key={size} value={size}>每页 {size} 条</option>)}
              </select>
              <div className="wb-permissions__pages">
                <AstryxButton label="上一页" tooltip="上一页" variant="ghost" size="sm" isIconOnly isDisabled={page === 1}
                  icon={<ChevronLeft size={16} aria-hidden="true" />} onClick={() => setPage(page - 1)} />
                {pageNumbers.map((number, index) => (
                  <span className="wb-permissions__page-slot" key={number}>
                    {index > 0 && number - pageNumbers[index - 1] > 1 ? <span aria-hidden="true">…</span> : null}
                    <button type="button" aria-label={`第 ${number} 页`}
                      aria-current={number === page ? "page" : undefined} onClick={() => setPage(number)}>{number}</button>
                  </span>
                ))}
                <AstryxButton label="下一页" tooltip="下一页" variant="ghost" size="sm" isIconOnly isDisabled={page === lastPage}
                  icon={<ChevronRight size={16} aria-hidden="true" />} onClick={() => setPage(page + 1)} />
              </div>
            </div>
          </nav>
        </section>
        {selected ? (
          <OperationDrawer title="权限详情" onClose={() => setSelectedCode(undefined)}>
            <dl className="wb-permissions__details">
              <div><dt>权限名称</dt><dd>{selected.name}</dd></div>
              <div><dt>权限码</dt><dd><code>{selected.code}</code></dd></div>
              <div><dt>所属菜单</dt><dd>{selected.menu}</dd></div>
              <div><dt>用途</dt><dd>{selected.usage}</dd></div>
            </dl>
          </OperationDrawer>
        ) : null}
      </ListState>
    </>
  );
}

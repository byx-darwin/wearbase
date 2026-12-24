import { useState, type FormEvent } from "react";
import { useQuery } from "@tanstack/react-query";
import { Pencil, Plus, Trash2 } from "lucide-react";
import { api } from "../api";
import { ApiError } from "../api/errors";
import { useRefreshAfterWrite, useSessionQueryKey } from "../auth/queryKeys";
import { hasPermission, useSession } from "../auth/session";
import { Alert } from "../components/Alert";
import { Button } from "../components/Button";
import { Field } from "../components/Field";
import { PageHeader } from "../components/PageHeader";
import { ListState } from "../components/ListState";
import type { DepartmentItem } from "../generated";
import { departmentPath } from "../lib/departments";
import { ForbiddenPage } from "./errors/ForbiddenPage";
import { OperationDrawer } from "./integrations/OperationDrawer";
import "./integrations/operations.css";

const DIRECTORY_READ = ["user:read", "access:review", "department:manage"];
const EMPTY: DepartmentItem[] = [];

type Edit = { item?: DepartmentItem; name: string; parentId: string; delete?: boolean };

export function Departments() {
  const { session } = useSession();
  const canRead = DIRECTORY_READ.some(permission => hasPermission(session, permission));
  const canManage = hasPermission(session, "department:manage");
  const refreshAfterWrite = useRefreshAfterWrite();
  const key = useSessionQueryKey(["departments"]);
  const directory = useQuery({
    queryKey: key,
    queryFn: () => api.listDepartments(),
    enabled: canRead,
    retry: false,
  });
  const items = directory.data?.items ?? EMPTY;
  const [search, setSearch] = useState("");
  const [edit, setEdit] = useState<Edit>();
  const [error, setError] = useState("");
  const [changed, setChanged] = useState(false);
  const [busy, setBusy] = useState(false);

  function open(next: Edit) {
    setError("");
    setChanged(false);
    setEdit(next);
  }

  async function save(event: FormEvent) {
    event.preventDefault();
    if (!edit || busy || !canManage) return;
    setBusy(true);
    setError("");
    try {
      await api.saveDepartment(edit.delete ? {
        id: edit.item?.id, expectedRevision: edit.item?.revision, delete: true,
      } : {
        id: edit.item?.id, name: edit.name, parentId: edit.parentId || undefined,
        expectedRevision: edit.item?.revision ?? "0",
      });
      setEdit(undefined);
      setChanged(true);
      refreshAfterWrite("audit-events", "dashboard-recent-audit");
      await directory.refetch();
    } catch (cause) {
      setError(cause instanceof ApiError && cause.isRevisionConflict()
        ? "部门已变化，或已有下级、成员或申请引用该部门。请重新读取。"
        : cause instanceof ApiError ? cause.userMessage() : "部门变更未确认，请重新读取。");
    } finally {
      setBusy(false);
    }
  }

  if (!canRead) return <ForbiddenPage />;
  const needle = search.trim().toLowerCase();
  const rows = items.map(item => ({ item, path: departmentPath(items, item.id) }))
    .filter(row => row.path.toLowerCase().includes(needle))
    .sort((left, right) => left.path.localeCompare(right.path, "zh-CN"));
  const currentPath = edit?.item ? departmentPath(items, edit.item.id) : "";
  return (
    <>
      <PageHeader title="部门管理" actions={canManage ?
        <Button onClick={() => open({ name: "", parentId: "" })} disabled={!directory.isSuccess}>
          <Plus size={16} aria-hidden="true" /> 新增部门
        </Button> : undefined} />
      {changed ? <Alert kind="success">部门目录已更新。</Alert> : null}
      <ListState loading={directory.isLoading} error={directory.error} onRetry={() => void directory.refetch()}>
        <section className="card">
          <div className="card__body">
            <Field label="搜索部门" htmlFor="departmentSearch">
              <input id="departmentSearch" className="input" type="search" value={search}
                onChange={event => setSearch(event.target.value)} />
            </Field>
            {rows.length ? (
              <table className="wearbase-operations-table">
                <thead><tr><th>部门</th><th>成员</th>{canManage ? <th>操作</th> : null}</tr></thead>
                <tbody>{rows.map(({ item, path }) => (
                  <tr key={item.id}>
                    <td><strong>{path}</strong></td>
                    <td>{item.memberCount ?? "—"}</td>
                    {canManage ? <td>
                      <Button className="wearbase-operation-icon" variant="ghost" aria-label={`编辑 ${path}`}
                        onClick={() => open({ item, name: item.name, parentId: item.parentId ?? "" })}>
                        <Pencil size={18} aria-hidden="true" />
                      </Button>
                      <Button className="wearbase-operation-icon" variant="ghost" aria-label={`删除 ${path}`}
                        onClick={() => open({ item, name: item.name, parentId: "", delete: true })}>
                        <Trash2 size={18} aria-hidden="true" />
                      </Button>
                    </td> : null}
                  </tr>
                ))}</tbody>
              </table>
            ) : <p>{needle ? "没有匹配的部门。" : "暂无部门。"}</p>}
          </div>
        </section>
      </ListState>
      {edit ? <OperationDrawer title={edit.delete ? "删除部门" : edit.item ? "编辑部门" : "新增部门"}
        onClose={() => setEdit(undefined)} busy={busy}>
        <form onSubmit={save}>
          {error ? <Alert kind="error">{error}</Alert> : null}
          {edit.delete ? <p>确认删除「{currentPath}」？</p> : (
            <>
              <Field label="部门名称" htmlFor="departmentName" required>
                <input className="input" id="departmentName" required maxLength={80} value={edit.name}
                  onChange={event => setEdit({ ...edit, name: event.target.value })} />
              </Field>
              <Field label="上级部门" htmlFor="departmentParent">
                <select className="input" id="departmentParent" value={edit.parentId}
                  onChange={event => setEdit({ ...edit, parentId: event.target.value })}>
                  <option value="">无</option>
                  {items.map(item => {
                    const path = departmentPath(items, item.id);
                    if (edit.item && (edit.item.id === item.id || path.startsWith(currentPath + " / "))) return null;
                    return <option key={item.id} value={item.id}>{path}</option>;
                  })}
                </select>
              </Field>
            </>
          )}
          <Button type="submit" disabled={busy}>{edit.delete ? "确认删除" : "保存"}</Button>
        </form>
      </OperationDrawer> : null}
    </>
  );
}

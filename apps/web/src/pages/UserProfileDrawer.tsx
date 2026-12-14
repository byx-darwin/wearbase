import { useState, type FormEvent } from "react";
import { api } from "../api";
import { ApiError } from "../api/errors";
import type { User } from "../api/types";
import { Alert } from "../components/Alert";
import { Button } from "../components/Button";
import { Field } from "../components/Field";
import type { DepartmentItem } from "../generated";
import { departmentPath } from "../lib/departments";
import { OperationDrawer } from "./integrations/OperationDrawer";

export function UserProfileDrawer({ user, departments, self, onClose, onReload, onSaved }: {
  user: User;
  departments: DepartmentItem[];
  self: boolean;
  onClose: () => void;
  onReload: (id: string) => Promise<User>;
  onSaved: () => void;
}) {
  const [displayName, setDisplayName] = useState(user.displayName);
  const [departmentId, setDepartmentId] = useState(user.departmentId ?? "");
  const [status, setStatus] = useState(user.status);
  const [review, setReview] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [needsRefresh, setNeedsRefresh] = useState(false);

  async function reload() {
    setBusy(true);
    try {
      const record = await onReload(user.userId);
      setDisplayName(record.displayName);
      setDepartmentId(record.departmentId ?? "");
      setStatus(record.status);
      setNeedsRefresh(false);
      setReview(false);
      setError("");
    } catch (cause) {
      setError(cause instanceof ApiError ? cause.userMessage() : "暂时无法重新读取用户。");
    } finally {
      setBusy(false);
    }
  }

  async function save(event: FormEvent) {
    event.preventDefault();
    if (busy || needsRefresh) return;
    if (status !== user.status && !review) {
      setReview(true);
      return;
    }
    setBusy(true);
    setError("");
    try {
      await api.updateUser({
        userId: user.userId, displayName, expectedRevision: user.revision,
        status: status !== user.status ? status : undefined,
        departmentId: departmentId && departmentId !== user.departmentId ? departmentId : undefined,
        clearDepartment: !departmentId && user.departmentId ? true : undefined,
      });
      onSaved();
    } catch (cause) {
      const stale = !(cause instanceof ApiError) || cause.isRevisionConflict() || cause.classify() === "uncertain";
      setError(stale ? "请重新读取用户资料，核对当前内容后再保存。"
        : cause instanceof ApiError ? cause.userMessage() : "无法保存用户资料。");
      setNeedsRefresh(stale);
    } finally {
      setBusy(false);
    }
  }

  return (
    <OperationDrawer title="编辑用户资料" onClose={onClose} busy={busy}>
      <form onSubmit={save}>
        {error ? <Alert kind="error">{error}</Alert> : null}
        {needsRefresh ? <Button variant="secondary" onClick={() => void reload()} disabled={busy}>重新读取</Button> : null}
        <Field label="姓名" htmlFor="editUserName" required>
          <input id="editUserName" className="input" required maxLength={80} value={displayName}
            readOnly={busy || review} onChange={event => setDisplayName(event.target.value)} />
        </Field>
        {departments.length ? <Field label="部门" htmlFor="editUserDepartment">
          <select id="editUserDepartment" className="input" value={departmentId}
            disabled={busy || review} onChange={event => setDepartmentId(event.target.value)}>
            <option value="">无</option>
            {departments.map(department => (
              <option key={department.id} value={department.id}>{departmentPath(departments, department.id)}</option>
            ))}
          </select>
        </Field> : null}
        <Field label="账号状态" htmlFor="editUserStatus">
          <select id="editUserStatus" className="input" value={status} disabled={self || busy || review}
            onChange={event => setStatus(event.target.value)}>
            <option value="ACTIVE">正常</option>
            <option value="DISABLED">停用</option>
          </select>
        </Field>
        {review ? <Alert kind="warning">{status === "DISABLED"
          ? "停用后，该用户的现有会话会失效。"
          : "启用后，该用户可通过原企业身份和验证器登录。"}</Alert> : null}
        {review ? <Button variant="secondary" onClick={() => setReview(false)} disabled={busy}>返回修改</Button> : null}
        <Button type="submit" disabled={busy || needsRefresh}>{review ? "确认变更" : "保存"}</Button>
      </form>
    </OperationDrawer>
  );
}

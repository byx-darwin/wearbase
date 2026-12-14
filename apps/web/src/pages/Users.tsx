import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../api";
import { ApiError, type ConfirmationRequiredData } from "../api/errors";
import type { AssignRoleRequest, Role, User } from "../api/types";
import { useSessionQueryKey } from "../auth/queryKeys";
import { useRateLimit } from "../auth/ratelimit";
import { hasPermission, useSession } from "../auth/session";
import { isConfirmationExpired } from "../lib/confirmation";
import {
  clearPendingWrite,
  getPendingWrite,
  setPendingWrite,
  type PendingWritePhase,
} from "../lib/pendingWrites";
import { departmentPath } from "../lib/departments";
import { useAllPages } from "../lib/useAllPages";
import { Alert } from "../components/Alert";
import { Button } from "../components/Button";
import { ConfirmDialog } from "../components/ConfirmDialog";
import { Dialog } from "../components/Dialog";
import { DiffView } from "../components/DiffView";
import { EmptyState } from "../components/EmptyState";
import { Field } from "../components/Field";
import { ListState } from "../components/ListState";
import { StepUpDialog } from "../components/StepUpDialog";
import { PageHeader } from "../components/PageHeader";
import { RateLimitAlert } from "../components/RateLimitNotice";
import { StatusBadge } from "../components/StatusBadge";
import { ForbiddenPage } from "./errors/ForbiddenPage";
import { Pencil } from "lucide-react";
import { UserProfileDrawer } from "./UserProfileDrawer";
import "./integrations/operations.css";


interface AssignState {
  user: User;
  roleId: string;
}

interface AssignConfirmation {
  preview: ConfirmationRequiredData;
  assignment: AssignRoleRequest;
}

// 冻结的待核对意图（组件态缓存，权威源为 pendingWrites 内存存储，跨路由重挂保留）。
interface PendingAssign {
  roleId: string;
  phase: PendingWritePhase;
}

function roleName(roles: Role[], roleId: string): string {
  return roles.find((role) => role.roleId === roleId)?.name ?? roleId;
}

function pendingMessage(phase: PendingWritePhase): string {
  return phase === "saved"
    ? "已保存，列表未刷新，请点击「重新核对」。"
    : "操作结果待核对，请点击「重新核对」确认后提交。";
}

export function Users() {
  const { session, refresh } = useSession();
  const queryClient = useQueryClient();
  const sessionId = session?.sessionId ?? "";
  const canAssign = hasPermission(session, "user:role:assign");
  const canReadRoles = hasPermission(session, "role:read");
  const { blocked } = useRateLimit();

  const usersKey = useSessionQueryKey(["users"]);
  const rolesKey = useSessionQueryKey(["roles"]);

  const usersQuery = useAllPages<User>(
    usersKey,
    (token, size, manual) => api.listUsers(token, size, { manual }),
  );
  // 角色下拉选项需要 role:read（与 user:role:assign 是独立权限）。
  const rolesQuery = useAllPages<Role>(
    rolesKey,
    (token, size, manual) => api.listRoles(token, size, { manual }),
    { enabled: canReadRoles },
  );

  const departmentKey = useSessionQueryKey(["departments"]);
  const directory = useQuery({
    queryKey: departmentKey,
    queryFn: () => api.listDepartments(),
    retry: false,
  });
  const [departmentId, setDepartmentId] = useState("");
  const [search, setSearch] = useState("");
  const [editing, setEditing] = useState<User>();
  const [page, setPage] = useState(0);
  const pageSize = 20;
  const canManage = hasPermission(session, "user:manage");
  const canShowActions = canAssign || canManage;

  const departments = directory.data?.items ?? [];
  const [assignState, setAssignState] = useState<AssignState | null>(null);
  const [pending, setPending] = useState<PendingAssign | null>(null);
  const [confirmation, setConfirmation] = useState<AssignConfirmation | null>(null);
  const [stepUp, setStepUp] = useState<AssignRoleRequest | null>(null);
  const [stepUpError, setStepUpError] = useState<string | null>(null);
  const [assignError, setAssignError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [checking, setChecking] = useState(false);
  const [forbidden, setForbidden] = useState(false);
  const [notice, setNotice] = useState<{ kind: "success" | "error"; text: string } | null>(null);

  if (forbidden) {
    return <ForbiddenPage />;
  }

  const needle = search.trim().toLowerCase();
  const users = (usersQuery.data ?? []).filter(user =>
    (!departmentId || user.departmentId === departmentId) &&
    (!needle || [user.userId, user.displayName].some(value => value.toLowerCase().includes(needle))));
  const pageIndex = Math.min(page, Math.max(0, Math.ceil(users.length / pageSize) - 1));
  const visibleUsers = users.slice(pageIndex * pageSize, (pageIndex + 1) * pageSize);
  function loginTime(user: User) {
    return user.lastLoginAt ? new Intl.DateTimeFormat("zh-CN", { dateStyle: "short", timeStyle: "short" })
      .format(new Date(user.lastLoginAt)) : "—";
  }

  const roles = rolesQuery.data ?? [];
  const readOnly = pending !== null;

  // 打开分配弹窗：若该目标存在冻结的待核对意图，恢复只读「待核对」态，不重新编辑。
  function openAssign(user: User) {
    const frozen = sessionId ? getPendingWrite(sessionId, "assign", user.userId) : undefined;
    setConfirmation(null);
    closeStepUp();
    if (frozen && frozen.kind === "assign") {
      setAssignState({ user, roleId: frozen.roleId });
      setPending({ roleId: frozen.roleId, phase: frozen.phase });
      setAssignError(pendingMessage(frozen.phase));
    } else {
      setAssignState({ user, roleId: "" });
      setPending(null);
      setAssignError(null);
    }
  }

  // 关闭弹窗不清除待核对意图：重开同一目标仍先核对（只读）。
  function closeAssign() {
    setAssignState(null);
    setConfirmation(null);
    closeStepUp();
    setAssignError(null);
  }

  function closeStepUp() {
    setStepUp(null);
    setStepUpError(null);
  }

  function resolvePending(userId: string) {
    if (sessionId) {
      clearPendingWrite(sessionId, "assign", userId);
    }
    setPending(null);
  }

  // 只读核对权威状态：结果未明或已保存但刷新失败时，仅允许重读，不允许重新写入。
  // 调用方可显式传入冻结目标与阶段，避免异步更新后读到过期闭包状态。
  async function reconcileAssign(
    explicitUserId?: string,
    explicitRoleId?: string,
    explicitPhase?: PendingWritePhase,
    manual = false,
  ) {
    const targetUserId = explicitUserId ?? assignState?.user.userId ?? "";
    const targetRoleId = explicitRoleId ?? pending?.roleId ?? assignState?.roleId ?? "";
    const currentPhase = explicitPhase ?? pending?.phase ?? "unknown";
    if (!targetUserId || !sessionId) {
      return;
    }
    setConfirmation(null);
    setChecking(true);
    setAssignError(null);
    try {
      // 「重新核对」按钮为手动（绕过限流门控）；写入后的自动核对仍受门控约束。
      let fresh: User[];
      if (manual) {
        const result = await usersQuery.refetchManual();
        if (result.error) {
          throw result.error;
        }
        fresh = result.data ?? [];
      } else {
        fresh = await queryClient.fetchQuery<User[]>({ queryKey: usersKey });
      }
      const updated = fresh.find((user) => user.userId === targetUserId);
      if (!updated) {
        // 目标已删除：无可核对对象，关闭并清除待核对状态，页面级提示可见。
        resolvePending(targetUserId);
        setNotice({ kind: "error", text: "目标用户已不存在，操作已关闭。" });
        setAssignError(null);
        setAssignState(null);
        return;
      }
      if (updated.roleIds.includes(targetRoleId)) {
        // 写入已生效。
        resolvePending(targetUserId);
        setNotice({ kind: "success", text: "角色已分配" });
        closeAssign();
        return;
      }
      // 最新状态仍不含目标角色。
      setAssignState((prev) => (prev ? { ...prev, user: updated } : prev));
      if (currentPhase === "saved") {
        // 已保存但核对不一致：保持待核对，只允许重读。
        setAssignError("已保存，但核对结果与预期不一致，请点击「重新核对」。");
      } else {
        // 结果未明但确认未生效：清除待核对，允许按最新信息重新预览后提交。
        resolvePending(targetUserId);
        setAssignError("操作结果未确认，已按最新信息刷新，请重新预览后提交。");
      }
    } catch {
      // 核对读取失败：保持待核对，只允许重读，不自动补交。
      setAssignError(pendingMessage(currentPhase));
    } finally {
      setChecking(false);
    }
  }

  async function handleWriteError(err: unknown, assignment: AssignRoleRequest) {
    if (!(err instanceof ApiError)) {
      setAssignError("分配失败，请重试。");
      return;
    }
    if (err.isPermissionDenied()) {
      // 服务端新近撤权：清除相关数据并进入可返回的无权视图，刷新会话权限。
      setForbidden(true);
      setAssignState(null);
      setConfirmation(null);
      closeStepUp();
      if (assignState && sessionId) {
        clearPendingWrite(sessionId, "assign", assignState.user.userId);
      }
      setPending(null);
      queryClient.removeQueries({ queryKey: usersKey });
      void refresh();
      return;
    }
    if (err.isStepUpRequired()) {
      setConfirmation(null);
        setStepUpError(assignment.stepUpToken ? "本次验证已失效，请重新输入验证码。" : null);
      setStepUp({
        userId: assignment.userId,
        roleId: assignment.roleId,
        expectedRevision: assignment.expectedRevision,
        confirmationToken: assignment.confirmationToken,
        stepUpToken: undefined,
      });
      return;
    }
    if (err.isConfirmationRequired()) {
      const preview = err.confirmationData();
      setConfirmation(preview ? { preview, assignment } : null);
      return;
    }
    if (err.isRevisionConflict() || err.isUncertainOutcome()) {
      // 冻结待核对意图（结果未明），再只读核对。
      const targetUserId = assignState?.user.userId ?? "";
      const targetRoleId = assignState?.roleId ?? "";
      if (targetUserId && sessionId) {
        setPendingWrite(sessionId, {
          kind: "assign",
          target: targetUserId,
          roleId: targetRoleId,
          phase: "unknown",
        });
      }
      setPending({ roleId: targetRoleId, phase: "unknown" });
      await reconcileAssign(targetUserId, targetRoleId, "unknown");
      return;
    }
    setAssignError(err.userMessage());
  }

  async function submitAssign(request?: AssignRoleRequest) {
    if (!assignState?.roleId) {
      return;
    }
    const assignment = request ?? {
      userId: assignState.user.userId,
      roleId: assignState.roleId,
      expectedRevision: assignState.user.revision,
      confirmationToken: undefined,
      stepUpToken: undefined,
    };
    setBusy(true);
    setAssignError(null);
    try {
      await api.assignRole(assignment);
      // 写入已成功：冻结为「已保存」待核对态，并立即只读核对权威状态。
      const targetUserId = assignment.userId;
      const targetRoleId = assignment.roleId;
      if (sessionId) {
        setPendingWrite(sessionId, {
          kind: "assign",
          target: targetUserId,
          roleId: targetRoleId,
          phase: "saved",
        });
      }
      setPending({ roleId: targetRoleId, phase: "saved" });
      setNotice({ kind: "success", text: "角色已分配" });
      await reconcileAssign(targetUserId, targetRoleId, "saved");
    } catch (err) {
      await handleWriteError(err, assignment);
    } finally {
      setBusy(false);
    }
  }

  async function handleConfirm() {
    if (!confirmation) {
      return;
    }
    if (isConfirmationExpired(confirmation.preview)) {
      await reconcileAssign();
      return;
    }
    await submitAssign({ ...confirmation.assignment, confirmationToken: confirmation.preview.confirmationToken });
  }

  async function handleStepUp(code: string) {
    if (!stepUp || busy) {
      return;
    }
    const assignment = stepUp;
    const { userId, roleId, expectedRevision } = assignment;
    setBusy(true);
    setStepUpError(null);
    try {
      const grant = await api.verifyStepUp({ code, assignRole: { userId, roleId, expectedRevision } });
      closeStepUp();
      await submitAssign({ ...assignment, stepUpToken: grant.stepUpToken });
    } catch (err) {
      if (err instanceof ApiError && err.isStepUpDisabled()) {
        closeStepUp();
        setAssignError("此操作已关闭二次验证，请重新确认。");
      } else if (err instanceof ApiError && (err.isPermissionDenied() || err.isRevisionConflict())) {
        closeStepUp();
        await handleWriteError(err, assignment);
      } else {
        setStepUpError(err instanceof ApiError ? err.userMessage() : "验证失败，请重试。");
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <PageHeader
        title="用户管理"
        actions={departments.length ? <Field label="部门" htmlFor="userDepartmentFilter">
          <select id="userDepartmentFilter" className="input" value={departmentId}
            onChange={event => { setDepartmentId(event.target.value); setPage(0); }}>
            <option value="">全部部门</option>
            {departments.map(item => <option key={item.id} value={item.id}>{departmentPath(departments, item.id)}</option>)}
          </select>
        </Field> : undefined}
      />

      {notice ? <Alert kind={notice.kind}>{notice.text}</Alert> : null}
      <div className="wearbase-operations-toolbar">
        <Field label="搜索用户" htmlFor="userSearch">
          <input className="input" id="userSearch" type="search" value={search}
            onChange={event => { setSearch(event.target.value); setPage(0); }} />
        </Field>
      </div>


      <ListState
        loading={usersQuery.isLoading}
        error={usersQuery.error}
        onRetry={() => void usersQuery.refetchManual()}
      >
        {users.length === 0 ? (
          <div className="card">
            <div className="card__body">
              <EmptyState title="暂无用户" />
            </div>
          </div>
        ) : (
          <>
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <th>用户</th>
                    <th>用户 ID</th>
                    {departments.length ? <th>部门</th> : null}
                    <th>状态</th>
                    <th>角色</th>
                    <th>最近登录</th>
                    {canShowActions ? <th>操作</th> : null}
                  </tr>
                </thead>
                <tbody>
                  {visibleUsers.map((user) => (
                    <tr key={user.userId}>
                      <td>{user.displayName}</td>
                      <td className="mono">{user.userId}</td>
                      {departments.length ? <td>{user.departmentId ? departmentPath(departments, user.departmentId) : "—"}</td> : null}
                      <td>
                        <StatusBadge status={user.status} />
                      </td>
                      <td>
                        {user.roleIds.map((roleId) => (
                          <span key={roleId} className="code-chip">
                            {roleName(roles, roleId)}
                          </span>
                        ))}
                      </td>
                      <td>{loginTime(user)}</td>
                      {canShowActions ? <td>
                        {canManage ? <Button className="wearbase-operation-icon" variant="ghost"
                          aria-label={`编辑 ${user.displayName}`} onClick={() => setEditing(user)}>
                          <Pencil size={18} aria-hidden="true" />
                        </Button> : null}
                        {canAssign ? <Button variant="secondary" onClick={() => openAssign(user)}>分配角色</Button> : null}
                      </td> : null}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            <div className="card-rows">
              {visibleUsers.map((user) => (
                <div className="card-row" key={user.userId}>
                  <div className="card-row__label">用户</div>
                  <div className="card-row__value">{user.displayName}</div>
                  <div className="card-row__label">用户 ID</div>
                  <div className="card-row__value mono">{user.userId}</div>
                  {user.departmentId ? <>
                    <div className="card-row__label">部门</div>
                    <div className="card-row__value">{departmentPath(departments, user.departmentId) || user.departmentId}</div>
                  </> : null}
                  <div className="card-row__label">状态</div>
                  <div className="card-row__value">
                    <StatusBadge status={user.status} />
                  </div>
                  <div className="card-row__label">角色</div>
                  <div className="card-row__value">
                    {user.roleIds.map((roleId) => (
                      <span key={roleId} className="code-chip">
                        {roleName(roles, roleId)}
                      </span>
                    ))}
                  </div>
                  <div className="card-row__label">最近登录</div>
                  <div className="card-row__value">{loginTime(user)}</div>
                  {canManage ? <Button variant="secondary" block onClick={() => setEditing(user)}>
                    编辑资料
                  </Button> : null}
                  {canAssign ? (
                    <div style={{ marginTop: 12 }}>
                      <Button variant="secondary" block onClick={() => openAssign(user)}>
                        分配角色
                      </Button>
                    </div>
                  ) : null}
                </div>
              ))}
            </div>
            {users.length > pageSize ? <nav className="wearbase-operations-pager" aria-label="用户列表分页">
              <span>第 {pageIndex + 1} 页，共 {Math.ceil(users.length / pageSize)} 页</span>
              <div>
                <Button variant="secondary" disabled={pageIndex === 0} onClick={() => setPage(pageIndex - 1)}>上一页</Button>
                <Button variant="secondary" disabled={(pageIndex + 1) * pageSize >= users.length}
                  onClick={() => setPage(pageIndex + 1)}>下一页</Button>
              </div>
            </nav> : null}
          </>
        )}
      </ListState>

      {editing ? <UserProfileDrawer key={editing.userId} user={editing} departments={departments} self={editing.userId === session?.userId}
        onClose={() => setEditing(undefined)}
        onReload={async (id) => {
          const latest = await usersQuery.refetchManual();
          if (latest.error) throw latest.error;
          const user = latest.data?.find(item => item.userId === id);
          if (!user) throw new Error("User removed");
          setEditing(user);
          return user;
        }}
        onSaved={() => {
          setEditing(undefined);
          setNotice({ kind: "success", text: "用户资料已保存" });
          void usersQuery.refetchManual();
          void directory.refetch();
        }} /> : null}

      <Dialog
        open={assignState !== null && confirmation === null && stepUp === null}
        title="分配角色"
        onClose={closeAssign}
        busy={busy || checking}
        footer={
          <>
            <Button
              variant="secondary"
              onClick={closeAssign}
              disabled={busy || checking}
              data-dialog-cancel="true"
            >
              取消
            </Button>
            {readOnly ? (
              <Button
                variant="secondary"
                onClick={() => void reconcileAssign(undefined, undefined, undefined, true)}
                loading={checking}
              >
                重新核对
              </Button>
            ) : null}
            <Button
              onClick={() => void submitAssign()}
              loading={busy}
              disabled={
                !assignState?.roleId ||
                blocked ||
                busy ||
                checking ||
                readOnly ||
                !canReadRoles
              }
            >
              分配
            </Button>
          </>
        }
      >
        {assignState ? (
          <>
            {assignError ? <Alert kind="error">{assignError}</Alert> : null}
            <RateLimitAlert />
            {!canReadRoles ? (
              <Alert kind="warning">无角色读取权限，无法列出可分配角色，请先联系管理员授权。</Alert>
            ) : null}
            {canReadRoles && rolesQuery.isLoading ? <div className="skeleton skeleton-row" aria-hidden="true" /> : null}
            {canReadRoles && rolesQuery.error ? (
              <div className="state" role="alert">
                <p>角色列表读取失败</p>
                <Button variant="secondary" onClick={() => void rolesQuery.refetchManual()}>
                  重试读取角色
                </Button>
              </div>
            ) : null}
            <p style={{ marginBottom: 12 }}>
              为 <strong>{assignState.user.displayName}</strong> 添加一个角色。
            </p>
            <div className="card-row__label">当前角色</div>
            <div className="card-row__value" style={{ marginBottom: 12 }}>
              {assignState.user.roleIds.length === 0
                ? "暂无角色"
                : assignState.user.roleIds.map((roleId) => (
                    <span key={roleId} className="code-chip">
                      {roleName(roles, roleId)}
                    </span>
                  ))}
            </div>
            <Field label="目标角色" htmlFor="assign-role" required>
              <select
                id="assign-role"
                className="select"
                value={assignState.roleId}
                disabled={readOnly || !canReadRoles || rolesQuery.isLoading || Boolean(rolesQuery.error)}
                onChange={(event) =>
                  setAssignState({ ...assignState, roleId: event.target.value })
                }
              >
                <option value="">请选择角色</option>
                {roles.map((role) => (
                  <option key={role.roleId} value={role.roleId}>
                    {role.name}
                  </option>
                ))}
              </select>
            </Field>
          </>
        ) : null}
      </Dialog>

      <ConfirmDialog
        open={assignState !== null && confirmation !== null}
        title="确认分配角色"
        confirmLabel="确认分配"
        busy={busy || checking}
        onConfirm={() => void handleConfirm()}
        onCancel={() => setConfirmation(null)}
      >
        {confirmation ? <DiffView diff={confirmation.preview.diff} /> : null}
      </ConfirmDialog>
      {assignState && stepUp ? (
        <StepUpDialog
          title="验证角色分配"
          confirmLabel="验证并分配"
          busy={busy}
          error={stepUpError}
          onVerify={(code) => void handleStepUp(code)}
          onCancel={closeStepUp}
        >
          <p>为 <strong>{assignState.user.displayName}</strong> 添加 <strong>{roleName(roles, stepUp.roleId)}</strong>。</p>
        </StepUpDialog>
      ) : null}
    </>
  );
}

import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { api } from "../api";
import { ApiError, type ConfirmationRequiredData } from "../api/errors";
import type { PermissionInfo, Role, SetRolePermissionsRequest } from "../api/types";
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
import { useAllPages } from "../lib/useAllPages";
import { Alert } from "../components/Alert";
import { Button } from "../components/Button";
import { ConfirmDialog } from "../components/ConfirmDialog";
import { Dialog } from "../components/Dialog";
import { DiffView } from "../components/DiffView";
import { EmptyState } from "../components/EmptyState";
import { ListState } from "../components/ListState";
import { StepUpDialog } from "../components/StepUpDialog";
import { PageHeader } from "../components/PageHeader";
import { RateLimitAlert } from "../components/RateLimitNotice";
import { ForbiddenPage } from "./errors/ForbiddenPage";

interface EditState {
  role: Role;
  permissions: string[];
}

interface PermissionConfirmation {
  preview: ConfirmationRequiredData;
  request: SetRolePermissionsRequest;
}

interface PendingSave {
  permissions: string[];
  phase: PendingWritePhase;
}

function samePermissions(a: string[], b: string[]): boolean {
  const left = [...a].sort();
  const right = [...b].sort();
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function pendingMessage(phase: PendingWritePhase): string {
  return phase === "saved"
    ? "已保存，列表未刷新，请点击「重新核对」。"
    : "操作结果待核对，请点击「重新核对」确认后提交。";
}

export function Roles() {
  const { session, refresh } = useSession();
  const queryClient = useQueryClient();
  const sessionId = session?.sessionId ?? "";
  const canWrite = hasPermission(session, "role:permission:write");
  const canManagePolicies = hasPermission(session, "security:policy:manage");
  const canReadAudit = hasPermission(session, "audit:read");
  const canManageRateLimits = hasPermission(session, "rate-limit:manage");
  const canReadPermissions = hasPermission(session, "permission:read");
  const { blocked } = useRateLimit();

  const rolesKey = useSessionQueryKey(["roles"]);
  const permissionsKey = useSessionQueryKey(["permissions"]);

  const rolesQuery = useAllPages<Role>(
    rolesKey,
    (token, size, manual) => api.listRoles(token, size, { manual }),
  );
  // 权限字典是编辑复选项的数据源，需要 permission:read（独立于 role:permission:write）。
  const permissionsQuery = useAllPages<PermissionInfo>(
    permissionsKey,
    (token, size, manual) => api.listPermissions(token, size, { manual }),
    { enabled: canReadPermissions },
  );

  const [editState, setEditState] = useState<EditState | null>(null);
  const [pending, setPending] = useState<PendingSave | null>(null);
  const [confirmation, setConfirmation] = useState<PermissionConfirmation | null>(null);
  const [stepUp, setStepUp] = useState<SetRolePermissionsRequest | null>(null);
  const [stepUpError, setStepUpError] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [checking, setChecking] = useState(false);
  const [forbidden, setForbidden] = useState(false);
  const [notice, setNotice] = useState<{ kind: "success" | "error"; text: string } | null>(null);

  if (forbidden) {
    return <ForbiddenPage />;
  }

  const roles = rolesQuery.data ?? [];
  const permissions = permissionsQuery.data ?? [];
  // 权限字典成功取得授权并加载完成，才允许整组替换提交（空复选项 ≠ 字典为空）。
  const permissionsReady = canReadPermissions && permissionsQuery.isSuccess;
  const readOnly = pending !== null;

  function closeStepUp() {
    setStepUp(null);
    setStepUpError(null);
  }

  function openEdit(role: Role) {
    closeStepUp();
    const frozen = sessionId ? getPendingWrite(sessionId, "permissions", role.roleId) : undefined;
    setConfirmation(null);
    if (frozen && frozen.kind === "permissions") {
      setEditState({ role, permissions: [...frozen.permissions] });
      setPending({ permissions: [...frozen.permissions], phase: frozen.phase });
      setSaveError(pendingMessage(frozen.phase));
    } else {
      setEditState({ role, permissions: [...role.permissions] });
      setPending(null);
      setSaveError(null);
    }
  }

  // 关闭弹窗不清除待核对意图：重开同一目标仍先核对（只读）。
  function closeEdit() {
    closeStepUp();
    setEditState(null);
    setConfirmation(null);
    setSaveError(null);
  }

  function resolvePending(roleId: string) {
    if (sessionId) {
      clearPendingWrite(sessionId, "permissions", roleId);
    }
    setPending(null);
  }

  function togglePermission(code: string) {
    if (!editState || readOnly) {
      return;
    }
    const next = editState.permissions.includes(code)
      ? editState.permissions.filter((value) => value !== code)
      : [...editState.permissions, code];
    setEditState({ ...editState, permissions: next.sort() });
  }

  // 只读核对权威状态：结果未明或已保存但刷新失败时，仅允许重读，不允许重新写入。
  async function reconcileSave(
    explicitRoleId?: string,
    explicitPermissions?: string[],
    explicitPhase?: PendingWritePhase,
    manual = false,
  ) {
    const targetRoleId = explicitRoleId ?? editState?.role.roleId ?? "";
    const intended = explicitPermissions ?? pending?.permissions ?? editState?.permissions ?? [];
    const currentPhase = explicitPhase ?? pending?.phase ?? "unknown";
    if (!targetRoleId || !sessionId) {
      return;
    }
    setConfirmation(null);
    setChecking(true);
    setSaveError(null);
    try {
      // 「重新核对」按钮为手动（绕过限流门控）；写入后的自动核对仍受门控约束。
      let fresh: Role[];
      if (manual) {
        const result = await rolesQuery.refetchManual();
        if (result.error) {
          throw result.error;
        }
        fresh = result.data ?? [];
      } else {
        fresh = await queryClient.fetchQuery<Role[]>({ queryKey: rolesKey });
      }
      const updated = fresh.find((role) => role.roleId === targetRoleId);
      if (!updated) {
        // 目标已删除：无可核对对象，关闭并清除待核对状态，页面级提示可见。
        resolvePending(targetRoleId);
        setNotice({ kind: "error", text: "目标角色已不存在，操作已关闭。" });
        setSaveError(null);
        setEditState(null);
        return;
      }
      if (samePermissions(updated.permissions, intended)) {
        // 写入已生效。
        resolvePending(targetRoleId);
        setNotice({ kind: "success", text: "权限已更新" });
        closeEdit();
        return;
      }
      setEditState((prev) => (prev ? { ...prev, role: updated } : prev));
      if (currentPhase === "saved") {
        setSaveError("已保存，但核对结果与预期不一致，请点击「重新核对」。");
      } else {
        resolvePending(targetRoleId);
        setSaveError("操作结果未确认，已按最新信息刷新，请重新预览后提交。");
      }
    } catch {
      setSaveError(pendingMessage(currentPhase));
    } finally {
      setChecking(false);
    }
  }

  async function handleWriteError(err: unknown, request: SetRolePermissionsRequest) {
    if (!(err instanceof ApiError)) {
      setSaveError("保存失败，请重试。");
      return;
    }
    if (err.isPermissionDenied()) {
      closeStepUp();
      setForbidden(true);
      setEditState(null);
      setConfirmation(null);
      if (editState && sessionId) {
        clearPendingWrite(sessionId, "permissions", editState.role.roleId);
      }
      setPending(null);
      queryClient.removeQueries({ queryKey: rolesKey });
      void refresh();
      return;
    }
    if (err.isStepUpRequired()) {
      setConfirmation(null);
      setStepUpError(request.stepUpToken ? "本次验证已失效，请重新输入验证码。" : null);
      setStepUp({ ...request, stepUpToken: undefined });
      return;
    }
    if (err.isConfirmationRequired()) {
      const preview = err.confirmationData();
      setConfirmation(preview ? { preview, request } : null);
      return;
    }
    if (err.isRevisionConflict() || err.isUncertainOutcome()) {
      const targetRoleId = request.roleId;
      const intended = request.permissions;
      if (targetRoleId && sessionId) {
        setPendingWrite(sessionId, {
          kind: "permissions",
          target: targetRoleId,
          permissions: [...intended],
          phase: "unknown",
        });
      }
      setPending({ permissions: [...intended], phase: "unknown" });
      await reconcileSave(targetRoleId, [...intended], "unknown");
      return;
    }
    setSaveError(err.userMessage());
  }

  async function submitSave(verified?: SetRolePermissionsRequest) {
    if (!editState) {
      return;
    }
    const request = verified ?? {
      roleId: editState.role.roleId,
      permissions: editState.permissions,
      expectedRevision: editState.role.revision,
      confirmationToken: undefined,
      stepUpToken: undefined,
    };
    setBusy(true);
    setSaveError(null);
    try {
      await api.setRolePermissions(request);
      const targetRoleId = request.roleId;
      const intended = [...request.permissions];
      if (sessionId) {
        setPendingWrite(sessionId, {
          kind: "permissions",
          target: targetRoleId,
          permissions: intended,
          phase: "saved",
        });
      }
      setPending({ permissions: intended, phase: "saved" });
      setNotice({ kind: "success", text: "权限已更新" });
      await reconcileSave(targetRoleId, intended, "saved");
    } catch (err) {
      await handleWriteError(err, request);
    } finally {
      setBusy(false);
    }
  }

  async function handleConfirm() {
    if (!confirmation) {
      return;
    }
    if (isConfirmationExpired(confirmation.preview)) {
      await reconcileSave();
      return;
    }
    await submitSave({ ...confirmation.request, confirmationToken: confirmation.preview.confirmationToken });
  }

  async function verifyPermissionChange(code: string) {
    if (!stepUp || busy) return;
    const { roleId, permissions, expectedRevision } = stepUp;
    setStepUpError(null);
    setBusy(true);
    try {
      const grant = await api.verifyStepUp({ code, setRolePermissions: { roleId, permissions, expectedRevision } });
      closeStepUp();
      await submitSave({ ...stepUp, stepUpToken: grant.stepUpToken });
    } catch (err) {
      if (err instanceof ApiError && err.isStepUpDisabled()) {
        closeStepUp();
        setSaveError("此操作已关闭二次验证，请重新确认。");
      } else if (err instanceof ApiError && (err.isPermissionDenied() || err.isRevisionConflict())) {
        closeStepUp();
        await handleWriteError(err, stepUp);
      } else {
        setStepUpError(err instanceof ApiError ? err.userMessage() : "验证失败，请重试。");
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <PageHeader title="角色管理" subtitle="查看角色并配置权限集合" />

      {notice ? <Alert kind={notice.kind}>{notice.text}</Alert> : null}

      <ListState
        loading={rolesQuery.isLoading}
        error={rolesQuery.error}
        onRetry={() => void rolesQuery.refetchManual()}
      >
        {roles.length === 0 ? (
          <div className="card">
            <div className="card__body">
              <EmptyState title="暂无角色" />
            </div>
          </div>
        ) : (
          <>
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <th>角色</th>
                    <th>角色 ID</th>
                    <th>权限集合</th>
                    {canWrite ? <th>操作</th> : null}
                  </tr>
                </thead>
                <tbody>
                  {roles.map((role) => (
                    <tr key={role.roleId}>
                      <td>{role.name}</td>
                      <td className="mono">{role.roleId}</td>
                      <td>
                        {role.permissions.map((code) => (
                          <span key={code} className="code-chip">
                            {code}
                          </span>
                        ))}
                      </td>
                      {canWrite ? (
                        <td>
                          <Button variant="secondary" onClick={() => openEdit(role)}>
                            编辑权限
                          </Button>
                        </td>
                      ) : null}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            <div className="card-rows">
              {roles.map((role) => (
                <div className="card-row" key={role.roleId}>
                  <div className="card-row__label">角色</div>
                  <div className="card-row__value">
                    {role.name} <span className="mono">({role.roleId})</span>
                  </div>
                  <div className="card-row__label">权限集合</div>
                  <div className="card-row__value">
                    {role.permissions.map((code) => (
                      <span key={code} className="code-chip">
                        {code}
                      </span>
                    ))}
                  </div>
                  {canWrite ? (
                    <div style={{ marginTop: 12 }}>
                      <Button variant="secondary" block onClick={() => openEdit(role)}>
                        编辑权限
                      </Button>
                    </div>
                  ) : null}
                </div>
              ))}
            </div>
          </>
        )}
      </ListState>

      <Dialog
        open={editState !== null && confirmation === null && stepUp === null}
        title="编辑角色权限"
        onClose={closeEdit}
        busy={busy || checking}
        footer={
          <>
            <Button
              variant="secondary"
              onClick={closeEdit}
              disabled={busy || checking}
              data-dialog-cancel="true"
            >
              取消
            </Button>
            {readOnly ? (
              <Button
                variant="secondary"
                onClick={() => void reconcileSave(undefined, undefined, undefined, true)}
                loading={checking}
              >
                重新核对
              </Button>
            ) : null}
            <Button
              onClick={() => void submitSave()}
              loading={busy}
              disabled={blocked || busy || checking || readOnly || !permissionsReady}
            >
              保存
            </Button>
          </>
        }
      >
        {editState ? (
          <>
            {saveError ? <Alert kind="error">{saveError}</Alert> : null}
            <RateLimitAlert />
            <p style={{ marginBottom: 12 }}>
              为 <strong>{editState.role.name}</strong> 配置权限（保存前会比较新增与移除项）。
            </p>
            {!canReadPermissions ? (
              <Alert kind="warning">无权限读取权限字典，无法编辑权限集合。</Alert>
            ) : null}
            {canReadPermissions && permissionsQuery.isLoading ? (
              <div className="skeleton skeleton-row" aria-hidden="true" />
            ) : null}
            {canReadPermissions && permissionsQuery.error ? (
              <div className="state" role="alert">
                <p>权限字典读取失败</p>
                <Button variant="secondary" onClick={() => void permissionsQuery.refetchManual()}>
                  重试读取权限字典
                </Button>
              </div>
            ) : null}
            {permissionsReady ? (
              <fieldset style={{ border: "none", padding: 0, margin: 0 }}>
                <legend className="sr-only">权限选择</legend>
                {permissions.map((permission) => (
                  <label
                    key={permission.code}
                    style={{
                      display: "flex",
                      alignItems: "center",
                      gap: 10,
                      padding: "8px 0",
                    }}
                  >
                    <input
                      type="checkbox"
                      checked={editState.permissions.includes(permission.code)}
                      disabled={readOnly ||
                        (permission.code === "security:policy:manage" && (!canManagePolicies || editState.role.roleId === "admin")) ||
                        (permission.code === "audit:read" && (!canReadAudit || editState.role.roleId === "admin")) ||
                        (permission.code === "rate-limit:manage" && (!canManageRateLimits || editState.role.roleId === "admin"))}
                      onChange={() => togglePermission(permission.code)}
                      style={{ width: 18, height: 18 }}
                    />
                    <span>{permission.name}</span>
                    <span className="code-chip">{permission.code}</span>
                  </label>
                ))}
                {permissions.length === 0 ? <p style={{ color: "var(--muted)" }}>权限字典为空。</p> : null}
              </fieldset>
            ) : null}
          </>
        ) : null}
      </Dialog>

      <ConfirmDialog
        open={editState !== null && confirmation !== null}
        title="确认修改权限"
        confirmLabel="确认修改"
        busy={busy || checking}
        danger={
          confirmation?.preview.diff.after.permissions !== undefined &&
          (confirmation.preview.diff.after.permissions as string[]).length === 0
        }
        onConfirm={() => void handleConfirm()}
        onCancel={() => setConfirmation(null)}
      >
        {confirmation ? <DiffView diff={confirmation.preview.diff} /> : null}
      </ConfirmDialog>
      {editState && stepUp ? (
        <StepUpDialog
          title="验证角色权限变更"
          confirmLabel="验证并保存"
          busy={busy}
          error={stepUpError}
          onVerify={(code) => void verifyPermissionChange(code)}
          onCancel={closeStepUp}
        >
          <p>确认修改 <strong>{editState.role.name}</strong> 的权限。</p>
        </StepUpDialog>
      ) : null}
    </>
  );
}

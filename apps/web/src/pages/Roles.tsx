import { useId, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronDown, ChevronRight, Pencil, ShieldCheck } from "lucide-react";
import { api } from "../api";
import { listApiResources } from "../api/catalog";
import { ApiError, type ConfirmationRequiredData } from "../api/errors";
import type { PermissionInfo, Role, RoleGrantScope, RoleRpcScope, SetRolePermissionsRequest } from "../api/types";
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
import { DiffView } from "../components/DiffView";
import { EmptyState } from "../components/EmptyState";
import { ListState } from "../components/ListState";
import { StepUpDialog } from "../components/StepUpDialog";
import { RateLimitAlert } from "../components/RateLimitNotice";
import { ForbiddenPage } from "./errors/ForbiddenPage";
import "./role-api-scope.css";

interface EditState {
  role: Role;
  permissions: string[];
  grantScope?: RoleGrantScope;
  rpcScope?: RoleRpcScope;
}

interface PermissionConfirmation {
  preview: ConfirmationRequiredData;
  request: SetRolePermissionsRequest;
}

interface PendingSave {
  permissions: string[];
  grantScope?: RoleGrantScope;
  rpcScope?: RoleRpcScope;
  phase: PendingWritePhase;
}

const scopeViews = [
  { id: "rules", label: "菜单与按钮" },
  { id: "interfaces", label: "接口授权" },
] as const;

const permissionGroups = [
  { label: "用户管理", prefix: "user" },
  { label: "部门管理", prefix: "department" },
  { label: "存储配置", prefix: "storage" },
  { label: "短信配置", prefix: "notification" },
  { label: "角色权限", prefix: "role" },
  { label: "权限字典", prefix: "permission" },
  { label: "申请审批", prefix: "access" },
  { label: "审计记录", prefix: "audit" },
  { label: "限流配置", prefix: "rate-limit" },
  { label: "二次验证", prefix: "security" },
];

function samePermissions(a: string[], b: string[]): boolean {
  const left = [...a].sort();
  const right = [...b].sort();
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function sameGrantScope(current: RoleGrantScope | undefined, desired: RoleGrantScope | undefined): boolean {
  if (!desired) return true;
  if (desired.inherited) return !current || current.inherited === true;
  return Boolean(current && !current.inherited && samePermissions(current.roleIds ?? [], desired.roleIds));
}

function sameRpcScope(current: RoleRpcScope | undefined, desired: RoleRpcScope | undefined): boolean {
  if (!desired) return true;
  if (desired.inherited) return !current || current.inherited === true;
  return Boolean(current && !current.inherited && samePermissions(current.rpcNames ?? [], desired.rpcNames));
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
  const [search, setSearch] = useState("");
  const [selectedId, setSelectedId] = useState("");
  const [scopeView, setScopeView] = useState(0);
  const scopeId = useId();

  const resourcesKey = useSessionQueryKey(["role-rpc-catalog"]);
  const resources = useQuery({
    queryKey: resourcesKey,
    queryFn: () => listApiResources(),
    enabled: !forbidden && editState?.role.canEditGrantScope === true && canReadPermissions,
    retry: false,
  });
  const roles = rolesQuery.data ?? [];
  const permissions = permissionsQuery.data ?? [];
  const needle = search.trim().toLowerCase();
  const filtered = roles.filter((role) => [role.name, role.roleId].some((value) => value.toLowerCase().includes(needle)));
  const selectedRole = editState?.role ?? filtered.find((role) => role.roleId === selectedId) ?? filtered[0];
  const activeView = scopeViews[scopeView].id;
  // 权限字典成功取得授权并加载完成，才允许整组替换提交（空复选项 ≠ 字典为空）。
  const permissionsReady = canReadPermissions && permissionsQuery.isSuccess;
  const readOnly = pending !== null;

  if (forbidden) {
    return <ForbiddenPage />;
  }

  function closeStepUp() {
    setStepUp(null);
    setStepUpError(null);
  }

  function openEdit(role: Role) {
    setSelectedId(role.roleId);
    closeStepUp();
    const frozen = sessionId ? getPendingWrite(sessionId, "permissions", role.roleId) : undefined;
    setConfirmation(null);
    if (frozen && frozen.kind === "permissions") {
      setEditState({ role, permissions: [...frozen.permissions], grantScope: frozen.grantScope, rpcScope: frozen.rpcScope });
      setPending({ permissions: [...frozen.permissions], phase: frozen.phase, grantScope: frozen.grantScope, rpcScope: frozen.rpcScope });
      setSaveError(pendingMessage(frozen.phase));
    } else {
      setEditState({ role, permissions: [...role.permissions] });
      setPending(null);
      setSaveError(null);
    }
  }

  // 离开编辑后保留待核对意图，重开同一目标时先核对。
  function closeEdit() {
    closeStepUp();
    setEditState(null);
    setConfirmation(null);
    setSaveError(null);
    setPending(null);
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
    explicitGrantScope?: RoleGrantScope,
    explicitRpcScope?: RoleRpcScope,
  ) {
    const targetRoleId = explicitRoleId ?? editState?.role.roleId ?? "";
    const intended = explicitPermissions ?? pending?.permissions ?? editState?.permissions ?? [];
    const currentPhase = explicitPhase ?? pending?.phase ?? "unknown";
    const intendedScope = explicitGrantScope ?? pending?.grantScope ?? editState?.grantScope;
    const intendedRpcs = explicitRpcScope ?? pending?.rpcScope ?? editState?.rpcScope;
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
      if (samePermissions(updated.permissions, intended) && sameGrantScope(updated.grantScope, intendedScope)
        && sameRpcScope(updated.rpcScope, intendedRpcs)) {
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
          grantScope: request.grantScope, rpcScope: request.rpcScope,
          phase: "unknown",
        });
      }
      setPending({ permissions: [...intended], grantScope: request.grantScope, rpcScope: request.rpcScope, phase: "unknown" });
      await reconcileSave(targetRoleId, [...intended], "unknown", false, request.grantScope, request.rpcScope);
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
      ...(editState.grantScope ? { grantScope: editState.grantScope } : {}),
      ...(editState.rpcScope ? { rpcScope: editState.rpcScope } : {}),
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
          grantScope: request.grantScope, rpcScope: request.rpcScope,
          phase: "saved",
        });
      }
      setPending({ permissions: intended, grantScope: request.grantScope, rpcScope: request.rpcScope, phase: "saved" });
      setNotice({ kind: "success", text: "权限已更新" });
      await reconcileSave(targetRoleId, intended, "saved", false, request.grantScope, request.rpcScope);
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
    const { roleId, permissions, expectedRevision, grantScope, rpcScope } = stepUp;
    setStepUpError(null);
    setBusy(true);
    try {
      const grant = await api.verifyStepUp({ code, setRolePermissions: {
        roleId, permissions, expectedRevision, ...(grantScope ? { grantScope } : {}),
        ...(rpcScope ? { rpcScope } : {}),
      } });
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
      <h1 className="sr-only">角色权限</h1>
      {notice ? <Alert kind={notice.kind}>{notice.text}</Alert> : null}

      <div className="wb-role-layout">
        <ListState loading={rolesQuery.isLoading} error={rolesQuery.error} onRetry={() => void rolesQuery.refetchManual()}>
          <section className="card wb-role-list" aria-labelledby="role-list-heading">
            <div className="wb-role-head">
              <h2 id="role-list-heading">角色</h2>
              <p>共 {filtered.length} 个</p>
            </div>
            <div className="wb-role-filters">
              <input className="input" type="search" aria-label="搜索角色" placeholder="搜索名称或角色 ID"
                value={search} disabled={editState !== null} onChange={(event) => setSearch(event.target.value)} />
            </div>
            {filtered.map((role) => (
              <button className="wb-role-row" key={role.roleId} type="button"
                aria-pressed={role.roleId === selectedRole?.roleId}
                disabled={editState !== null && role.roleId !== selectedRole?.roleId}
                onClick={() => {
                  setSelectedId(role.roleId);
                  if (role.roleId !== selectedRole?.roleId) setScopeView(0);
                }}
              >
                <span className="wb-role-icon"><ShieldCheck size={16} aria-hidden="true" /></span>
                <span className="wb-role-row__text"><strong>{role.name}</strong><small>{role.roleId}</small></span>
                <ChevronRight size={14} aria-hidden="true" />
              </button>
            ))}
            {filtered.length === 0 ? <EmptyState title={search ? "没有匹配的角色" : "暂无角色"} /> : null}
          </section>
        </ListState>

        {selectedRole && (!rolesQuery.error || editState) ? (
          <div className="wb-role-details">
            <section className="card wb-role-profile" aria-labelledby="selected-role-heading">
              <div>
                <h2 id="selected-role-heading">{selectedRole.name}</h2>
                <p className="mono">{selectedRole.roleId}</p>
              </div>
              {canWrite && !editState ? (
                <Button variant="secondary" onClick={() => openEdit(selectedRole)}>
                  <Pencil size={15} aria-hidden="true" />编辑权限
                </Button>
              ) : null}
            </section>

            <section className="card wb-role-permissions" aria-labelledby="role-permissions-heading">
              <div className="wb-role-head"><h2 id="role-permissions-heading">权限配置</h2></div>
              {selectedRole.canEditGrantScope || selectedRole.grantScope ? (
                <GrantScopeEditor roles={roles} value={editState?.grantScope ?? selectedRole.grantScope}
                  disabled={!editState || !selectedRole.canEditGrantScope || readOnly || busy || checking}
                  onChange={(grantScope) => editState && setEditState({ ...editState, grantScope })} />
              ) : null}
              <div className="wb-role-views" role="tablist" aria-label="授权类型">
                {scopeViews.map((view, index) => (
                  <button type="button" key={view.id} role="tab" id={scopeId + view.id}
                    aria-selected={index === scopeView} aria-controls={scopeId + "-panel"} tabIndex={index === scopeView ? 0 : -1}
                    onKeyDown={(event) => {
                      const targets: Partial<Record<string, number>> = { ArrowLeft: 1 - index, ArrowRight: 1 - index, Home: 0, End: 1 };
                      const target = targets[event.key];
                      if (target === undefined) return;
                      event.preventDefault();
                      setScopeView(target);
                      document.getElementById(scopeId + scopeViews[target].id)?.focus();
                    }}
                    onClick={() => setScopeView(index)}>{view.label}</button>
                ))}
              </div>

              <div className="wb-role-permissions__body" role="tabpanel" id={scopeId + "-panel"}
                aria-labelledby={scopeId + activeView} tabIndex={0}>
                {editState ? (
                  <>
                    {saveError ? <Alert kind="error">{saveError}</Alert> : null}
                    <RateLimitAlert />
                    {!canReadPermissions ? <Alert kind="warning">无权限读取权限字典，无法编辑权限集合。</Alert> : null}
                  </>
                ) : null}

                {activeView === "interfaces" ? (
                  !editState || !selectedRole.canEditGrantScope ? (
                    <RoleRpcSummary scope={selectedRole.rpcScope} />
                  ) : resources.isSuccess ? (
                    <RpcScopeEditor
                      rpcs={resources.data.items.filter((item) => item.roleScoped).map((item) => item.rpc)}
                      value={editState.rpcScope ?? editState.role.rpcScope}
                      disabled={readOnly || busy || checking}
                      onChange={(rpcScope) => setEditState({ ...editState, rpcScope })}
                    />
                  ) : resources.error ? (
                    <Button variant="secondary" onClick={() => void listApiResources({ manual: true })
                      .then((data) => queryClient.setQueryData(resourcesKey, data)).catch(() => undefined)}>
                      重试读取接口资源
                    </Button>
                  ) : <RoleRpcSummary scope={selectedRole.rpcScope} />
                ) : null}

                {activeView === "rules" ? (
                  <>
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
                      <RolePermissionGroups
                        key={selectedRole.roleId}
                        permissions={permissions}
                        checked={editState?.permissions ?? selectedRole.permissions}
                        disabled={(code) => !editState || readOnly || busy || checking ||
                          (code === "security:policy:manage" && (!canManagePolicies || selectedRole.roleId === "admin")) ||
                          (code === "audit:read" && (!canReadAudit || selectedRole.roleId === "admin")) ||
                          (code === "rate-limit:manage" && (!canManageRateLimits || selectedRole.roleId === "admin"))}
                        onChange={togglePermission}
                      />
                    ) : !canReadPermissions ? (
                      <div className="wb-role-code-list">{selectedRole.permissions.map((code) => (
                        <span className="code-chip" key={code}>{code}</span>
                      ))}</div>
                    ) : null}
                  </>
                ) : null}
              </div>

              {editState ? (
                <div className="wb-role-footer">
                  <Button variant="secondary" onClick={closeEdit} disabled={busy || checking}>取消</Button>
                  {readOnly ? (
                    <Button variant="secondary" loading={checking}
                      onClick={() => void reconcileSave(undefined, undefined, undefined, true)}>重新核对</Button>
                  ) : null}
                  <Button onClick={() => void submitSave()} loading={busy}
                    disabled={blocked || busy || checking || readOnly || !permissionsReady}>保存</Button>
                </div>
              ) : null}
            </section>
          </div>
        ) : null}
      </div>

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

function RoleRpcSummary({ scope }: { scope?: RoleRpcScope }) {
  if (!scope || scope.inherited) return <p className="wb-role-empty">接口调用范围按权限判断。</p>;
  if (scope.rpcNames.length === 0) return <p className="wb-role-empty">未授予任何受角色控制的接口。</p>;
  return <ul className="wb-role-rpc-summary">{scope.rpcNames.map((rpc) => <li className="mono" key={rpc}>{rpc}</li>)}</ul>;
}

function RolePermissionGroups({ permissions, checked, disabled, onChange }: {
  permissions: PermissionInfo[];
  checked: string[];
  disabled: (code: string) => boolean;
  onChange: (code: string) => void;
}) {
  const [search, setSearch] = useState("");
  if (permissions.length === 0) return <p className="wb-role-empty">权限字典为空。</p>;

  const needle = search.trim().toLowerCase();
  const known = new Set(permissionGroups.map((group) => group.prefix));
  const groups = permissionGroups.map(({ label, prefix }) => ({
    label, entries: permissions.filter((permission) => permission.code.split(":")[0] === prefix),
  }));
  groups.push({ label: "其他权限", entries: permissions.filter((permission) => !known.has(permission.code.split(":")[0])) });
  const visibleGroups = groups.map(({ label, entries }) => ({
    label, entries: entries.filter((permission) => label.includes(needle) ||
      permission.name.toLowerCase().includes(needle) || permission.code.toLowerCase().includes(needle)),
  })).filter((group) => group.entries.length > 0);

  return (
    <fieldset className="wb-role-tree">
      <legend className="sr-only">权限选择</legend>
      <div className="wb-role-tree__search">
        <input className="input" type="search" aria-label="搜索授权项"
          placeholder="搜索权限名称或权限码" value={search} onChange={(event) => setSearch(event.target.value)} />
      </div>
      {visibleGroups.length === 0 ? <p className="wb-role-empty">没有匹配的权限。</p> : null}
      {visibleGroups.map(({ label, entries }) => (
        <details open className="wb-role-tree__group" key={label}>
          <summary>
            <ChevronDown size={16} aria-hidden="true" />
            <strong>{label}</strong>
            <small>{entries.filter((permission) => checked.includes(permission.code)).length} / {entries.length}</small>
          </summary>
          {entries.map((permission) => (
            <label className="wb-role-tree__item" key={permission.code}>
              <input type="checkbox" checked={checked.includes(permission.code)} disabled={disabled(permission.code)}
                onChange={() => onChange(permission.code)} />
              <span>{permission.name}</span>
              <code>{permission.code}</code>
            </label>
          ))}
        </details>
      ))}
    </fieldset>
  );
}

function GrantScopeEditor({ roles, value, disabled, onChange }: {
  roles: Role[];
  value?: RoleGrantScope;
  disabled: boolean;
  onChange: (scope: RoleGrantScope) => void;
}) {
  const limited = value !== undefined && !value.inherited;
  const selected = value?.roleIds ?? [];
  return (
    <fieldset disabled={disabled} className="role-api-scope wb-role-delegation">
      <legend>可授予角色</legend>
      <p>控制此角色的成员可以给其他用户分配哪些角色。</p>
      <label>
        角色授予范围
        <select className="input" value={limited ? "limited" : "inherited"}
          onChange={(event) => onChange({ roleIds: [], inherited: event.target.value === "inherited" })}>
          <option value="inherited">按权限判断</option>
          <option value="limited">仅允许授予所选角色</option>
        </select>
      </label>
      {limited ? roles.filter((role) => role.roleId !== "admin").map((role) => (
        <label key={role.roleId}>
          <input
            type="checkbox"
            checked={selected.includes(role.roleId)}
            onChange={() => onChange({
              inherited: false,
              roleIds: selected.includes(role.roleId) ? selected.filter((id) => id !== role.roleId) : [...selected, role.roleId],
            })}
          /> {role.name}
        </label>
      )) : null}
    </fieldset>
  );
}


function RpcScopeEditor({ rpcs, value, disabled, onChange }: {
  rpcs: string[];
  value?: RoleRpcScope;
  disabled: boolean;
  onChange: (scope: RoleRpcScope) => void;
}) {
  const [search, setSearch] = useState("");
  const limited = value !== undefined && !value.inherited;
  const selected = value?.rpcNames ?? [];
  const filtered = rpcs.filter((rpc) => rpc.toLowerCase().includes(search.trim().toLowerCase()));
  return (
    <fieldset disabled={disabled} className="role-api-scope">
      <legend>接口授权</legend>
      <label>
        接口调用范围
        <select className="input" value={limited ? "limited" : "inherited"}
          onChange={(event) => onChange({ inherited: event.target.value === "inherited", rpcNames: [] })}>
          <option value="inherited">按权限判断</option>
          <option value="limited">仅允许调用所选接口</option>
        </select>
      </label>
      {limited && (
        <>
          <p>修改后，持有此角色的成员需要重新登录。</p>
          <input className="input" type="search" value={search} aria-label="筛选可授权接口"
            onChange={(event) => setSearch(event.target.value)} />
          <div className="role-api-scope__list">
            {filtered.map((rpc) => (
              <label key={rpc}>
                <input type="checkbox" checked={selected.includes(rpc)} onChange={() => onChange({
                  inherited: false,
                  rpcNames: selected.includes(rpc) ? selected.filter((name) => name !== rpc) : [...selected, rpc],
                })} /> {rpc}
              </label>
            ))}
          </div>
        </>
      )}
    </fieldset>
  );
}

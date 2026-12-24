import { useId, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronDown, ChevronLeft, ChevronRight, RefreshCw } from "lucide-react";
import { api } from "../api";
import { ApiError, type ConfirmationRequiredData } from "../api/errors";
import type { Application, Role } from "../api/types";
import { useRefreshAfterWrite, useSessionQueryKey } from "../auth/queryKeys";
import { useRateLimit } from "../auth/ratelimit";
import { hasPermission, useSession } from "../auth/session";
import { isConfirmationExpired } from "../lib/confirmation";
import { departmentPath } from "../lib/departments";
import { useAllPages } from "../lib/useAllPages";
import { Alert } from "../components/Alert";
import { Button } from "../components/Button";
import { ConfirmDialog } from "../components/ConfirmDialog";
import { DiffView } from "../components/DiffView";
import { EmptyState } from "../components/EmptyState";
import { ErrorState } from "../components/ErrorState";
import { Field } from "../components/Field";
import { ListState } from "../components/ListState";
import { PageHeader } from "../components/PageHeader";
import { RateLimitAlert } from "../components/RateLimitNotice";
import { StatusBadge } from "../components/StatusBadge";
import { ForbiddenPage } from "./errors/ForbiddenPage";
import "./integrations/operations.css";

const reviewFilters = [
  { value: "PENDING", label: "待审批" },
  { value: undefined, label: "全部" },
  { value: "APPROVED", label: "已批准" },
  { value: "REJECTED", label: "已拒绝" },
] as const;
type ReviewFilter = (typeof reviewFilters)[number]["value"];

const submittedDate = new Intl.DateTimeFormat("zh-CN", { dateStyle: "short", timeStyle: "short" });

type Decision = "APPROVE" | "REJECT";

interface ReviewDraft {
  applicationId: string;
  decision: Decision;
  roleId: string;
  note: string;
}

interface ReviewIntent {
  applicationId: string;
  decision: Decision;
  roleId?: string;
  note?: string;
  expectedRevision: string;
}

function describeOutcome(application: Application): string {
  if (application.status === "APPROVED") {
    return application.roleId ? "申请已批准，角色已分配。" : "申请已批准，角色未分配。";
  }
  if (application.status === "REJECTED") {
    return "申请已拒绝。";
  }
  return "申请已处理。";
}

export function Review() {
  const { session, refresh } = useSession();
  const queryClient = useQueryClient();
  const { blocked } = useRateLimit();
  const canAssign = hasPermission(session, "user:role:assign");
  const canReadRoles = hasPermission(session, "role:read");

  const refreshAfterWrite = useRefreshAfterWrite();
  const rolesKey = useSessionQueryKey(["roles"]);
  // 角色下拉需要 role:read（独立于 access:review / user:role:assign）。
  const rolesQuery = useAllPages<Role>(
    rolesKey,
    (token, size, manual) => api.listRoles(token, size, { manual }),
    { enabled: canReadRoles },
  );

  const canReview = hasPermission(session, "access:review");
  const [filter, setFilter] = useState<ReviewFilter>("PENDING");
  const [searchDraft, setSearchDraft] = useState("");
  const [search, setSearch] = useState("");
  const [pageSize, setPageSize] = useState(10);
  const [pageHistory, setPageHistory] = useState<Array<string | undefined>>([undefined]);
  const listKey = useSessionQueryKey(["access-applications"]);
  const listParams = { status: filter, search: search || undefined, pageSize, pageToken: pageHistory[pageHistory.length - 1] };
  const listQueryKey = [...listKey, listParams.status ?? "all", search, pageSize, listParams.pageToken ?? ""];
  const applications = useQuery({
    queryKey: listQueryKey,
    queryFn: () => api.listAccessApplications(listParams),
    enabled: canReview,
    retry: false,
  });
  const departmentsKey = useSessionQueryKey(["departments"]);
  const departments = useQuery({
    queryKey: departmentsKey,
    queryFn: () => api.listDepartments(),
    enabled: canReview,
    retry: false,
  });
  const detailId = useId();
  const [applicationId, setApplicationId] = useState("");
  const [application, setApplication] = useState<Application | null>(null);
  const [status, setStatus] = useState<"idle" | "loading" | "success" | "error" | "notfound">(
    "idle",
  );
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const [draft, setDraft] = useState<ReviewDraft | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [reconciling, setReconciling] = useState(false);
  // 写入结果未明（网络/5xx/40902）或「已保存但未核对」时：禁写，仅提供只读「重新核对」。
  const [reconcileNeeded, setReconcileNeeded] = useState(false);
  const [resultMessage, setResultMessage] = useState<string | null>(null);
  const [resultKind, setResultKind] = useState<"success" | "error">("success");
  const [confirmation, setConfirmation] = useState<ConfirmationRequiredData | null>(null);
  const [intent, setIntent] = useState<ReviewIntent | null>(null);
  const [forbidden, setForbidden] = useState(false);
  // 查询、提交与核对不能交错切换目标，避免旧请求更新新申请。
  const queryInFlightRef = useRef(false);
  const submitInFlightRef = useRef(false);
  const reconcileInFlightRef = useRef(false);

  if (forbidden || (applications.error instanceof ApiError && applications.error.isPermissionDenied())) {
    return <ForbiddenPage />;
  }

  const roles = rolesQuery.data ?? [];

  function clearConfirmation() {
    setConfirmation(null);
    setIntent(null);
  }

  function showApplication(result: Application) {
    setApplication(result);
    setDraft((current) => {
      if (result.status !== "PENDING") {
        return null;
      }
      if (current?.applicationId === result.applicationId) {
        return current;
      }
      return { applicationId: result.applicationId, decision: "APPROVE", roleId: "", note: "" };
    });
    setStatus("success");
  }

  function updateDraft(changes: Partial<Omit<ReviewDraft, "applicationId">>) {
    setDraft((current) => (current ? { ...current, ...changes } : current));
  }

  // 查询与写入共用：服务端新近撤权时保留会话、清受限内容、进入无权页并刷新可见权限。
  function handlePermissionDenied() {
    setForbidden(true);
    clearConfirmation();
    setApplication(null);
    setDraft(null);
    setStatus("idle");
    queryClient.removeQueries({ queryKey: rolesKey });
    queryClient.removeQueries({ queryKey: listKey });
    void refresh();
  }

  // 只读权威状态读取：抛错交由调用方按类型处理，不吞错。
  // manual 区分「用户点查询」与「写入后自动核对」：前者绕过限流门控，后者受门控约束。
  async function fetchApplication(id: string, manual = false): Promise<Application> {
    return api.getApplication({ applicationId: id }, { manual });
  }

  async function query(id = applicationId) {
    const target = id.trim();
    if (
      !target ||
      queryInFlightRef.current ||
      submitInFlightRef.current ||
      reconcileInFlightRef.current
    ) {
      return;
    }
    queryInFlightRef.current = true;
    clearConfirmation();
    setStatus("loading");
    setErrorMessage(null);
    setResultMessage(null);
    setReconcileNeeded(false);
    try {
      showApplication(await fetchApplication(target, true));
    } catch (err) {
      if (err instanceof ApiError && err.isPermissionDenied()) {
        handlePermissionDenied();
      } else if (err instanceof ApiError && err.isNotFound()) {
        setApplication(null);
        setStatus("notfound");
      } else {
        setErrorMessage(err instanceof ApiError ? err.userMessage() : "查询失败，请稍后重试。");
        setStatus("error");
      }
    } finally {
      queryInFlightRef.current = false;
    }
  }

  function currentIntent(): ReviewIntent | null {
    if (
      !draft ||
      application?.applicationId !== draft.applicationId ||
      application.status !== "PENDING"
    ) {
      return null;
    }
    const { decision, roleId, note } = draft;
    return {
      applicationId: application.applicationId,
      decision,
      roleId: decision === "APPROVE" && canAssign && roleId ? roleId : undefined,
      note: note.trim() || undefined,
      expectedRevision: application.revision,
    };
  }

  function refreshDecision(approved: boolean) {
    refreshAfterWrite("access-applications", "audit-events", "dashboard-recent-audit");
    if (approved) refreshAfterWrite("users", "departments");
  }

  // 核对权威状态：写入结果未明、确认过期、冲突或读取失败时，只读重读并按最新状态展示。
  // 先废弃旧确认凭据并关闭旧差异弹窗，用冻结目标单飞读取，避免重复读取与过期差异残留。
  async function reconcile(explicitId?: string, manual = false) {
    const id = explicitId ?? application?.applicationId;
    if (!id || queryInFlightRef.current || reconcileInFlightRef.current) {
      return;
    }
    reconcileInFlightRef.current = true;
    clearConfirmation();
    setReconciling(true);
    setReconcileNeeded(false);
    try {
      const fresh = await fetchApplication(id, manual);
      showApplication(fresh);
      if (fresh.status !== "PENDING") {
        refreshDecision(fresh.status === "APPROVED");
        setResultKind("success");
        setResultMessage(describeOutcome(fresh));
      } else {
        // 最新仍是 PENDING：旧意图已废弃，须用最新 revision 重新预览后提交。
        setResultKind("error");
        setResultMessage("操作结果未确认，已刷新最新状态，请重新预览后提交。");
      }
    } catch (err) {
      if (err instanceof ApiError && err.isPermissionDenied()) {
        handlePermissionDenied();
        return;
      }
      if (err instanceof ApiError && err.isNotFound()) {
        // 目标已删除：清除旧详情，按删除态呈现，不保留过期详情。
        setApplication(null);
        setStatus("notfound");
        setResultMessage(null);
        setReconcileNeeded(false);
        return;
      }
      setReconcileNeeded(true);
      setResultKind("error");
      setResultMessage("无法核对操作结果，请点击「重新核对」确认后提交。");
    } finally {
      setReconciling(false);
      reconcileInFlightRef.current = false;
    }
  }

  async function handleWriteError(err: unknown, base: ReviewIntent) {
    if (!(err instanceof ApiError)) {
      setResultKind("error");
      setResultMessage("提交失败，请重试。");
      return;
    }
    if (err.isPermissionDenied()) {
      handlePermissionDenied();
      return;
    }
    if (err.isConfirmationRequired()) {
      const data = err.confirmationData();
      setConfirmation(data ?? null);
      setIntent(data ? base : null);
      return;
    }
    if (err.isRevisionConflict() || err.isUncertainOutcome()) {
      await reconcile(base.applicationId);
      return;
    }
    setResultKind("error");
    setResultMessage(err.userMessage());
  }

  async function submitReview(confirmationToken?: string, frozen?: ReviewIntent) {
    const base = frozen ?? currentIntent();
    if (
      !base ||
      queryInFlightRef.current ||
      submitInFlightRef.current ||
      reconcileInFlightRef.current
    ) {
      return;
    }
    submitInFlightRef.current = true;
    setSubmitting(true);
    setResultMessage(null);
    setReconcileNeeded(false);
    try {
      const result = await api.review({
        applicationId: base.applicationId,
        decision: base.decision,
        roleId: base.roleId,
        note: base.note,
        expectedRevision: base.expectedRevision,
        confirmationToken,
      });
      // 写入已成功：先用响应结果告知用户，再只读核对权威状态。
      clearConfirmation();
      setResultKind("success");
      setResultMessage(
        result.roleAssigned
          ? `已${base.decision === "APPROVE" ? "批准" : "拒绝"}，角色已分配。`
          : base.decision === "APPROVE"
            ? "申请已批准，角色未分配。"
            : "申请已拒绝。",
      );
      refreshDecision(base.decision === "APPROVE");
      await reconcileAfterSave(base.applicationId);
    } catch (err) {
      await handleWriteError(err, base);
    } finally {
      setSubmitting(false);
      submitInFlightRef.current = false;
    }
  }

  // 成功写入后只读核对：读失败不得覆盖成功结果，仅标注「已保存，列表未刷新」并提供重查。
  async function reconcileAfterSave(id: string) {
    if (reconcileInFlightRef.current) {
      return;
    }
    reconcileInFlightRef.current = true;
    setReconciling(true);
    try {
      const fresh = await fetchApplication(id);
      showApplication(fresh);
      setReconcileNeeded(false);
    } catch (err) {
      if (err instanceof ApiError && err.isPermissionDenied()) {
        handlePermissionDenied();
        return;
      }
      if (err instanceof ApiError && err.isNotFound()) {
        setApplication(null);
        setStatus("notfound");
        setResultMessage(null);
        setReconcileNeeded(false);
        return;
      }
      setReconcileNeeded(true);
      setResultKind("success");
      setResultMessage("已保存，列表未刷新，请点击「重新核对」。");
    } finally {
      setReconciling(false);
      reconcileInFlightRef.current = false;
    }
  }

  async function handleConfirm() {
    if (!confirmation || !intent || intent.applicationId !== application?.applicationId) {
      return;
    }
    if (isConfirmationExpired(confirmation)) {
      // 过期：废弃令牌并关闭旧差异弹窗，用冻结目标单飞核对；核对完成后需重新预览。
      await reconcile(intent.applicationId);
      return;
    }
    // 确认提交冻结的意图，不使用活动表单构造请求，避免期间表单变化。
    await submitReview(confirmation.confirmationToken, intent);
  }

  function refreshList() {
    void queryClient.fetchQuery({
      queryKey: listQueryKey,
      queryFn: () => api.listAccessApplications(listParams, { manual: true }),
      staleTime: 0,
    }).catch(() => {});
  }

  function collapse() {
    clearConfirmation();
    setApplication(null);
    setDraft(null);
    setStatus("idle");
    setResultMessage(null);
    setReconcileNeeded(false);
  }

  const rows = applications.data?.items ?? [];
  const expanded = status === "success" ? application : null;
  const busy = status === "loading" || submitting || reconciling;
  const displayRows = expanded && !rows.some((item) => item.applicationId === expanded.applicationId)
    ? [expanded, ...rows]
    : rows;

  const detail = expanded ? (
    <section id={detailId} className="wearbase-review-detail" aria-labelledby={`${detailId}-heading`}>
      <div className="wearbase-review-detail__heading">
        <h3 id={`${detailId}-heading`}>申请详情</h3>
        <Button variant="ghost" disabled={busy} onClick={collapse}>收起详情</Button>
      </div>

      {resultMessage ? (
        <Alert kind={resultKind}>
          {resultMessage}
          {reconcileNeeded ? (
            <div style={{ marginTop: 8 }}>
              <Button
                variant="secondary"
                onClick={() => void reconcile(undefined, true)}
                loading={reconciling}
              >
                重新核对
              </Button>
            </div>
          ) : null}
        </Alert>
      ) : null}

      <div className="wearbase-review-detail__heading">
        <StatusBadge status={expanded.status} />
        <span className="mono wearbase-review-revision">版本 {expanded.revision}</span>
      </div>
      <dl className="wearbase-review-record">
        <div><dt>申请编号</dt><dd><code>{expanded.applicationId}</code></dd></div>
        <div><dt>申请人</dt><dd>{expanded.displayName ?? "未提供"}</dd></div>
        {expanded.departmentId ? <div><dt>部门</dt><dd>{
          departmentPath(departments.data?.items ?? [], expanded.departmentId) || expanded.departmentId
        }</dd></div> : null}
        <div><dt>已分配角色</dt><dd>{expanded.roleId ? <code>{expanded.roleId}</code> : "未分配"}</dd></div>
        {expanded.note !== undefined ? <div><dt>审批备注</dt><dd>{expanded.note}</dd></div> : null}
      </dl>

      {draft && expanded.status === "PENDING" ? (
        <div className="wearbase-review-decision">
          <Field label="审批决定" htmlFor="review-decision">
            <select
              id="review-decision"
              className="select"
              value={draft.decision}
              onChange={(event) => updateDraft({ decision: event.target.value as Decision })}
            >
              <option value="APPROVE">批准</option>
              <option value="REJECT">拒绝</option>
            </select>
          </Field>

          {draft.decision === "APPROVE" && canAssign ? (
            canReadRoles ? (
              <Field
                label="初始角色（可选）"
                htmlFor="review-role"
                hint="批准时不选角色则仅批准，需后续在用户管理中分配。"
              >
                <select
                  id="review-role"
                  className="select"
                  value={draft.roleId}
                  disabled={rolesQuery.isLoading || Boolean(rolesQuery.error)}
                  onChange={(event) => updateDraft({ roleId: event.target.value })}
                >
                  <option value="">不分配角色</option>
                  {roles.map((role) => (
                    <option key={role.roleId} value={role.roleId}>
                      {role.name}
                    </option>
                  ))}
                </select>
              </Field>
            ) : (
              <Alert kind="info">无角色读取权限，本次将仅批准（不分配角色）。</Alert>
            )
          ) : null}

          <Field label="审批备注" htmlFor="review-note">
            <textarea
              id="review-note"
              className="textarea"
              rows={3}
              value={draft.note}
              onChange={(event) => updateDraft({ note: event.target.value })}
            />
          </Field>

          <Button
            variant={draft.decision === "REJECT" ? "danger" : "primary"}
            onClick={() => void submitReview()}
            loading={submitting}
            disabled={blocked || reconcileNeeded || reconciling}
          >
            {draft.decision === "APPROVE" ? "批准" : "拒绝"}
          </Button>
        </div>
      ) : (
        <Alert kind="info">该申请已处理，如需变更请到用户管理调整角色。</Alert>
      )}
    </section>
  ) : null;

  return (
    <>
      <PageHeader title="申请审批" />
      <RateLimitAlert />
      <section className="card" aria-label="开通申请列表">
        <div className="card__body wearbase-review-toolbar">
          <form role="search" aria-label="筛选申请" className="wearbase-review-toolbar__form" onSubmit={(event) => {
            event.preventDefault();
            const term = searchDraft.trim();
            if (term === search && pageHistory.length === 1) refreshList();
            else {
              setSearch(term);
              setPageHistory([undefined]);
            }
          }}>
            <Field label="搜索申请" htmlFor="review-search">
              <input id="review-search" className="input" type="search" value={searchDraft} maxLength={128}
                placeholder="姓名或申请编号" onChange={(event) => setSearchDraft(event.target.value)} />
            </Field>
            <Button type="submit" variant="secondary" disabled={blocked} loading={applications.isFetching}>搜索</Button>
          </form>
          <form aria-label="按编号精确查询" className="wearbase-review-toolbar__form" onSubmit={(event) => {
            event.preventDefault();
            void query();
          }}>
            <Field label="申请编号" htmlFor="review-application-id">
              <input id="review-application-id" className="input mono" maxLength={128} value={applicationId}
                onChange={(event) => setApplicationId(event.target.value)} />
            </Field>
            <Button type="submit" disabled={blocked || busy}>查询</Button>
          </form>
          <Button variant="ghost" className="wearbase-operation-icon" aria-label="刷新申请列表" title="刷新申请列表"
            disabled={blocked} loading={applications.isFetching} onClick={refreshList}>
            <RefreshCw size={16} aria-hidden="true" />
          </Button>
        </div>
        <div className="wearbase-operations-tabs wearbase-review-tabs" role="group" aria-label="审批状态">
          {reviewFilters.map(({ value, label }) => (
            <Button key={label} variant="ghost" aria-pressed={filter === value} disabled={blocked}
              onClick={() => { setFilter(value); setPageHistory([undefined]); }}>{label}</Button>
          ))}
        </div>
        {status === "loading" ? <p role="status" className="wearbase-review-notice">正在读取申请详情…</p> : null}
        {status === "error" ? <ErrorState message={errorMessage ?? "查询失败"} /> : null}
        {status === "notfound" ? <EmptyState title="查无结果" description="请核对申请编号。" /> : null}
        {displayRows.length > 0 ? (
          <ul className="wearbase-review-rows">
            {displayRows.map((item) => {
              const isExpanded = expanded?.applicationId === item.applicationId;
              const row = isExpanded ? expanded : item;
              const name = row.displayName || "申请人";
              const submittedAt = "submittedAt" in item && typeof item.submittedAt === "string" &&
                Number.isFinite(Date.parse(item.submittedAt)) ? item.submittedAt : undefined;
              return (
                <li key={item.applicationId}>
                  <button type="button" className="wearbase-review-row" aria-label={`查看 ${name} 的申请`}
                    aria-expanded={isExpanded} aria-controls={isExpanded ? detailId : undefined}
                    disabled={blocked || busy} onClick={() => isExpanded ? collapse() : void query(item.applicationId)}>
                    <strong>{name}</strong>
                    {isExpanded ? null : <code>{item.applicationId}</code>}
                    <div className="wearbase-review-row__status">
                      {isExpanded ? null : <StatusBadge status={row.status} />}
                      {submittedAt ? <time dateTime={submittedAt}>{submittedDate.format(new Date(submittedAt))}</time> : null}
                    </div>
                    <ChevronDown size={16} className={isExpanded ? "wearbase-review-row__expanded" : undefined} aria-hidden="true" />
                  </button>
                  {isExpanded ? detail : null}
                </li>
              );
            })}
          </ul>
        ) : null}
        <ListState loading={applications.isLoading} error={applications.error} onRetry={refreshList}>
          {rows.length === 0 ? (
            <EmptyState title={search || filter !== "PENDING" ? "没有符合条件的申请" : "暂无待审批申请"} />
          ) : null}
          {rows.length || pageHistory.length > 1 ? (
            <nav className="wearbase-operations-pager" aria-label="申请列表分页">
              <span aria-live="polite">第 {pageHistory.length} 页</span>
              <div>
                <select className="select" aria-label="每页条数" value={pageSize} disabled={blocked || applications.isFetching}
                  onChange={(event) => { setPageSize(Number(event.target.value)); setPageHistory([undefined]); }}>
                  {[10, 20, 50].map((size) => <option key={size} value={size}>每页 {size} 条</option>)}
                </select>
                <Button variant="ghost" className="wearbase-operation-icon" aria-label="上一页" title="上一页"
                  disabled={blocked || applications.isFetching || pageHistory.length === 1}
                  onClick={() => setPageHistory(pageHistory.slice(0, -1))}><ChevronLeft size={18} aria-hidden="true" /></Button>
                <Button variant="ghost" className="wearbase-operation-icon" aria-label="下一页" title="下一页"
                  disabled={blocked || applications.isFetching || !applications.data?.nextPageToken}
                  onClick={() => {
                    const next = applications.data?.nextPageToken;
                    if (next) setPageHistory([...pageHistory, next]);
                  }}><ChevronRight size={18} aria-hidden="true" /></Button>
              </div>
            </nav>
          ) : null}
        </ListState>
      </section>

      <ConfirmDialog
        open={confirmation !== null}
        title={intent?.decision === "APPROVE" ? "确认批准" : "确认拒绝"}
        confirmLabel={intent?.decision === "APPROVE" ? "确认批准" : "确认拒绝"}
        danger={intent?.decision === "REJECT"}
        busy={submitting || reconciling}
        onConfirm={() => void handleConfirm()}
        onCancel={clearConfirmation}
      >
        {confirmation ? <DiffView diff={confirmation.diff} /> : null}
      </ConfirmDialog>
    </>
  );
}

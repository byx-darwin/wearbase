import { useLocation, useSearchParams } from "react-router-dom";
import { Context, requestPattern, timeRange, validRequestId } from "./monitor/shared";
import { useContext, useLayoutEffect, useState } from "react";
import { Eye, RefreshCw } from "lucide-react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../api";
import { ApiError } from "../api/errors";
import { useSessionQueryKey } from "../auth/queryKeys";
import { useRateLimit } from "../auth/ratelimit";
import { hasPermission, useSession } from "../auth/session";
import { Alert } from "../components/Alert";
import { Button } from "../components/Button";
import { EmptyState } from "../components/EmptyState";
import { Field } from "../components/Field";
import { ListState } from "../components/ListState";
import type { IncidentDetail } from "../generated";
import { OperationDrawer } from "./integrations/OperationDrawer";
import "./incidents.css";

const statuses: Record<string, string> = {
  pending: "待诊断", diagnosing: "诊断中", diagnosed: "已诊断", awaiting_review: "待审批",
  approved: "已批准", validating: "验证中", prepared: "MR 已备妥", rejected: "已拒绝", failed: "处理失败",
};
export { statuses as incidentStatuses };
const failureReasons = new Map([
  ["invalid_event", "事件内容不符合要求。"],
  ["base_changed", "提交基线已变更，请重新诊断。"],
  ["invalid_patch", "补丁不符合允许的范围或格式。"],
  ["invalid_output", "诊断结果不符合要求。"],
  ["busy", "本地 Agent 忙碌。"],
  ["unsafe_state", "本地工作目录未通过安全检查。"],
  ["unapproved_patch", "补丁与本地保存的提案不一致。"],
  ["verification_unavailable", "隔离验证环境不可用。"],
  ["verification_failed", "隔离验证未通过。"],
  ["task_unavailable", "本地 Agent 任务暂不可用。"],
  ["lease_expired", "处理超时，已达到重试上限。"],
  ["diagnosis_failed", "诊断失败。"],
  ["validation_failed", "验证失败。"],
]);
const time = new Intl.DateTimeFormat("zh-CN", { dateStyle: "short", timeStyle: "medium" });

type Notice = { kind: "success" | "warning"; message: string };

function useIncidentDenial(error: unknown) {
  const deny = useContext(Context)?.deny;
  useLayoutEffect(() => {
    if (error instanceof ApiError && error.isPermissionDenied()) deny?.();
  }, [error, deny]);
}

function IncidentBody({ data }: { data: IncidentDetail }) {
  const { incident, diagnosis, baseCommit, patchSha256, patch, reviewerId, reviewNote, report, mrTitle, mrBody } = data;
  const context = useContext(Context);
  const range = timeRange(Math.min(Date.now(), Date.parse(incident.createdAt) + 120000));
  const requestId = incident.requestId && validRequestId.test(incident.requestId) ? incident.requestId : undefined;
  const failure = report && incident.status !== "prepared" ? failureReasons.get(report) : undefined;
  return (
    <>
      {context && <div className="mon-tools">
        {context.can("overview") && <button onClick={() => context.go("overview", {}, range)}>故障时段指标</button>}
        {requestId && context.can("logs") && <button onClick={() => context.go("logs",{requestId}, range)}>关联日志</button>}
        {requestId && context.can("traces") && <button onClick={() => context.go("traces",{requestId}, range)}>关联调用链</button>}
      </div>}
      <dl className="audit-entry">
        <div className="audit-entry__request"><dt>事件</dt><dd>{incident.summary}</dd></div>
        <div><dt>状态</dt><dd>{statuses[incident.status]}</dd></div>
        <div><dt>发生次数</dt><dd>{incident.occurrences}</dd></div>
        <div><dt>首次发生</dt><dd>{time.format(new Date(incident.createdAt))}</dd></div>
        <div><dt>最后更新</dt><dd>{time.format(new Date(incident.updatedAt))}</dd></div>
        <div><dt>服务版本</dt><dd>{incident.version}</dd></div>
        <div><dt>修订号</dt><dd>{incident.revision}</dd></div>
        <div><dt>事件 ID</dt><dd><code>{incident.id}</code></dd></div>
        <div><dt>请求 ID</dt><dd><code>{incident.requestId ?? "—"}</code></dd></div>
        {baseCommit && <div className="audit-entry__request"><dt>基线提交</dt><dd><code>{baseCommit}</code></dd></div>}
        {patchSha256 && <div className="audit-entry__request"><dt>补丁 SHA-256</dt><dd><code>{patchSha256}</code></dd></div>}
        {reviewerId && <div><dt>审批人</dt><dd>{reviewerId}</dd></div>}
        {reviewNote && <div><dt>审批意见</dt><dd>{reviewNote}</dd></div>}
      </dl>
      {[
        ["诊断结论", diagnosis], ["补丁差异", patch],
        failure ? [incident.status === "failed" ? "失败原因" : "上一次失败原因", failure] : ["验证报告", report],
        ["MR 标题", mrTitle], ["MR 正文", mrBody],
      ].map(([title, text]) => text && <section key={title}><h3>{title}</h3><pre>{text}</pre></section>)}
    </>
  );
}

function IncidentDrawer({ id, onClose }: { id: string; onClose: (notice?: Notice) => void }) {
  const { session } = useSession();
  const { blocked } = useRateLimit();
  const queryClient = useQueryClient();
  const key = useSessionQueryKey(["incident", id]);
  const auditKey = useSessionQueryKey(["audit-events"]);
  const query = useQuery({
    queryKey: key, queryFn: () => api.getIncident(id), retry: false, gcTime: 0,
    // Never swap in a new patch underneath the reviewer or retain its source after closing.
    refetchOnWindowFocus: false, refetchOnReconnect: false,
  });
  useIncidentDenial(query.error);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const canReview = hasPermission(session, "audit:read") && hasPermission(session, "role:permission:write")
    && query.data?.incident.status === "awaiting_review";
  const disabled = busy || blocked || !query.data?.patchSha256;
  function retry() {
    void queryClient.fetchQuery({ queryKey: key, queryFn: () => api.getIncident(id, { manual: true }), retry: false })
      .catch(() => {});
  }
  async function review(decision: "approve" | "reject") {
    if (!canReview || disabled || !query.data?.patchSha256) return;
    setBusy(true);
    setError("");
    try {
      await api.reviewIncident({
        id, expectedRevision: query.data.incident.revision, patchSha256: query.data.patchSha256, decision,
        reviewNote: note.trim() || undefined,
      });
      onClose({ kind: "success", message: decision === "approve" ? "已批准补丁，等待隔离验证。" : "已拒绝补丁。" });
    } catch (err) {
      if (err instanceof ApiError && err.isRevisionConflict()) {
        onClose({ kind: "warning", message: "事件已变更，请重新打开详情并核对补丁。" });
      } else if (err instanceof ApiError && err.isPermissionDenied()) {
        onClose({ kind: "warning", message: "没有审批权限，请核对当前授权。" });
      } else {
        setError(err instanceof ApiError ? err.userMessage() : "提交失败，请先核对事件状态。");
      }
    } finally {
      // Both successful and rejected attempts are audited. The app disables refresh on mount.
      queryClient.removeQueries({ queryKey: auditKey, type: "inactive" });
      setBusy(false);
    }
  }
  return (
    <OperationDrawer title="故障详情" className="incident-drawer" busy={busy} onClose={() => onClose()}>
      <ListState loading={query.isLoading} error={query.error} onRetry={retry}>
        {query.data && <IncidentBody data={query.data} />}
        {canReview && (
          <section>
            <h3>审批补丁</h3>
            <p>批准后，Agent 将隔离验证这份补丁并准备 MR。推送和上线仍需单独授权。</p>
            <Field label="审批意见" htmlFor="incident-note" hint="可选，最多 256 字，请勿填写凭据。">
              <input id="incident-note" className="input" maxLength={256} disabled={busy}
                value={note} onChange={(event) => setNote(event.target.value)} />
            </Field>
            {error && <Alert kind="error">{error}</Alert>}
            <div className="incident-actions">
              <Button variant="danger" disabled={disabled} onClick={() => void review("reject")}>拒绝补丁</Button>
              <Button disabled={disabled} onClick={() => void review("approve")}>批准验证</Button>
            </div>
          </section>
        )}
      </ListState>
    </OperationDrawer>
  );
}

export function IncidentEvents() {
  const queryClient = useQueryClient();
  const { blocked } = useRateLimit();
  const context = useContext(Context);
  const [history, setCursors] = useState<Array<string | undefined>>(context?.selection.cursors ?? [undefined]);
  const [status, setStatus] = useState(context?.selection.status ?? "");
  const [requestId, setRequestId] = useState(context?.selection.requestId);
  const [search, setSearch] = useSearchParams();
  const location = useLocation();
  const initial = search.get("id") ?? "";
  const [legacyId, setLegacyId] = useState("");
  const selected = context ? (/^[a-f0-9]{32}$/.test(initial) ? initial : "") : legacyId;
  function setSelected(id: string) {
    if (!context) return setLegacyId(id);
    setSearch(id ? { id } : {}, { replace: true, state: { monitorKey: location.state?.monitorKey || location.key } });
  }
  function setHistory(cursors: Array<string | undefined>) {
    setCursors(cursors);
    context?.update({ cursors });
  }
  const [notice, setNotice] = useState<Notice>();
  const params = { requestId, status: status || undefined, beforeId: history[history.length - 1] };
  const key = useSessionQueryKey(["incidents", status, requestId ?? "", params.beforeId ?? ""]);
  const listKey = useSessionQueryKey(["incidents"]);
  const query = useQuery({
    queryKey: key, queryFn: ({signal}) => api.listIncidents(params, {signal}), retry: false, gcTime: 0,
    refetchOnWindowFocus: false, refetchOnReconnect: false,
  });
  useIncidentDenial(query.error);
  const next = query.data?.nextBeforeId;
  function refresh() {
    void queryClient.fetchQuery({
      queryKey: key, queryFn: () => api.listIncidents(params, { manual: true }), staleTime: 0, retry: false,
    }).catch(() => {});
  }
  function close(result?: Notice) {
    setSelected("");
    if (result) {
      setNotice(result);
      queryClient.removeQueries({ queryKey: listKey, type: "inactive" });
      refresh();
    }
  }
  return (
    <section className="card">
      <div className="wearbase-operations-toolbar">
        {context && <form className="mon-tools" onSubmit={e => {
          e.preventDefault();
          const value = String(new FormData(e.currentTarget).get("requestId")).trim() || undefined;
          setRequestId(value); context.update({ requestId: value });
          setHistory([undefined]); setNotice(undefined);
        }}>
          <input name="requestId" aria-label="请求 ID" placeholder="按请求 ID 筛选" pattern={requestPattern} defaultValue={requestId} />
          <Button variant="secondary" type="submit" disabled={blocked}>查询</Button>
        </form>}
        <select className="input" aria-label="事件状态" disabled={blocked} value={status}
          onChange={(event) => { setHistory([undefined]); setStatus(event.target.value); context?.update({ status: event.target.value }); setNotice(undefined); }}>
          <option value="">全部状态</option>
          {Object.entries(statuses).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
        </select>
        <Button variant="secondary" aria-label="刷新事件" disabled={blocked} loading={query.isFetching} onClick={refresh}>
          <RefreshCw size={16} aria-hidden="true" />刷新
        </Button>
      </div>
      {notice && <Alert kind={notice.kind}>{notice.message}</Alert>}
      <ListState loading={query.isLoading} error={query.error} onRetry={refresh}>
        {query.data?.items.length ? (
          <table className="wearbase-operations-table" aria-label="故障事件">
            <thead><tr>{["事件", "状态", "次数", "版本", "首次发生", "请求 ID", "详情"].map(label =>
              <th scope="col" key={label}>{label}</th>)}</tr></thead>
            <tbody>
              {query.data.items.map(item => (
                <tr key={item.id}>
                  <td><strong>{item.summary}</strong><br />{item.category}</td>
                  <td data-label="状态">{statuses[item.status]}</td>
                  <td data-label="次数">{item.occurrences}</td>
                  <td data-label="版本">{item.version}</td>
                  <td data-label="首次发生">{time.format(new Date(item.createdAt))}</td>
                  <td data-label="请求 ID"><code>{item.requestId ?? "—"}</code></td>
                  <td><Button variant="ghost" className="wearbase-operation-icon" title="查看详情" aria-label={`查看 ${item.summary}`}
                    disabled={blocked} onClick={() => { setSelected(item.id); setNotice(undefined); }}>
                    <Eye size={16} aria-hidden="true" />
                  </Button></td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : <EmptyState title="当前范围内没有故障事件" />}
        {(history.length > 1 || next) && (
          <nav className="wearbase-operations-pager" aria-label="故障事件分页">
            <Button variant="secondary" disabled={blocked || history.length === 1}
              onClick={() => setHistory(history.slice(0, -1))}>上一页</Button>
            <Button variant="secondary" disabled={blocked || !next} onClick={() => setHistory([...history, next])}>下一页</Button>
          </nav>
        )}
      </ListState>
      {selected && <IncidentDrawer id={selected} onClose={close} />}
    </section>
  );
}

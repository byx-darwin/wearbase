import { useState, type FormEvent } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { Eye } from "lucide-react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../api";
import { ApiError } from "../api/errors";
import type { AuditEventItem, AuditMethod, AuditOutcome, ListEventsRequest } from "../api/types";
import { useSessionQueryKey } from "../auth/queryKeys";
import { useRateLimit } from "../auth/ratelimit";
import { Alert } from "../components/Alert";
import { Button } from "../components/Button";
import { EmptyState } from "../components/EmptyState";
import { Field } from "../components/Field";
import { ListState } from "../components/ListState";
import { PageHeader } from "../components/PageHeader";
import { RateLimitAlert } from "../components/RateLimitNotice";
import { ForbiddenPage } from "./errors/ForbiddenPage";
import { IncidentEvents } from "./IncidentEvents";
import { OperationDrawer } from "./integrations/OperationDrawer";
import "./integrations/operations.css";

export const methodLabels: Record<AuditMethod, string> = {
  AUDIT_METHOD_UNSPECIFIED: "全部操作",
  AUDIT_METHOD_SAVE_ALERT_RULE: "保存告警规则",
  AUDIT_METHOD_SET_ALERT_RULE_ENABLED: "变更告警启停状态",
  AUDIT_METHOD_LIST_LOGS: "检索结构化日志",
  AUDIT_METHOD_GET_TRACE: "查看调用链详情",
  AUDIT_METHOD_LIST_TRACES: "检索调用链",
  AUDIT_METHOD_LIST_SLOW_OPERATIONS: "检索慢操作样本",
  AUDIT_METHOD_ASSIGN_ROLE: "分配用户角色",
  AUDIT_METHOD_SET_ROLE_PERMISSIONS: "修改角色权限",
  AUDIT_METHOD_SET_STEP_UP_POLICY: "保存二次验证策略（历史）",
  AUDIT_METHOD_SET_STORAGE_CONFIG: "保存对象存储配置",
  AUDIT_METHOD_SAVE_SMS_SCENE: "保存短信验证码场景",
  AUDIT_METHOD_SET_NOTIFICATION_CONFIG: "保存通知渠道配置",
  AUDIT_METHOD_CONFIRM_TOTP_REPLACEMENT: "更换登录验证器",
  AUDIT_METHOD_REVIEW_APPLICATION: "审批开通申请",
  AUDIT_METHOD_REVIEW_INCIDENT: "审批事件补丁",
  AUDIT_METHOD_UPDATE_USER: "变更用户资料",
  AUDIT_METHOD_SAVE_DEPARTMENT: "保存组织部门",
  AUDIT_METHOD_SAVE_MENU_RULE: "保存菜单规则",
  AUDIT_METHOD_CONFIRM_PROFILE_EMAIL: "验证个人邮箱",
};

export const outcomeLabels: Record<AuditOutcome, string> = {
  AUDIT_OUTCOME_UNSPECIFIED: "全部结果",
  AUDIT_OUTCOME_SUCCEEDED: "成功",
  AUDIT_OUTCOME_REJECTED: "拒绝",
};

const emptyFilters: ListEventsRequest = {
  requestId: undefined,
  actorUserId: undefined,
  method: "AUDIT_METHOD_UNSPECIFIED",
  outcome: "AUDIT_OUTCOME_UNSPECIFIED",
  fromTime: undefined,
  toTime: undefined,
  pageSize: 30,
  beforeEventId: undefined,
};

const eventTime = new Intl.DateTimeFormat("zh-CN", { dateStyle: "short", timeStyle: "medium" });

function AuditEntries({ items, onSelect }: { items: AuditEventItem[]; onSelect: (item: AuditEventItem) => void }) {
  if (items.length === 0) return <EmptyState title="当前范围内没有审计记录" />;
  return (
    <section className="card">
      <table className="wearbase-operations-table" role="table" aria-label="审计结果">
        <thead><tr role="row">
          <th scope="col" role="columnheader">操作</th>
          <th scope="col" role="columnheader">结果</th>
          <th scope="col" role="columnheader">操作者</th>
          <th scope="col" role="columnheader">时间</th>
          <th scope="col" role="columnheader">关联 ID</th>
          <th scope="col" role="columnheader">详情</th>
        </tr></thead>
        <tbody role="rowgroup">
          {items.map((item) => (
            <tr key={item.eventId} role="row">
              <td role="cell"><strong>{methodLabels[item.method]}</strong></td>
              <td role="cell" data-label="结果"><span>{outcomeLabels[item.outcome]} <code>{item.businessCode}</code></span></td>
              <td role="cell" data-label="操作者">{item.actorUserId || "未认证"}</td>
              <td role="cell" data-label="时间"><time dateTime={item.occurredAt}>{eventTime.format(new Date(item.occurredAt))}</time></td>
              <td role="cell" data-label="关联 ID"><code>{item.requestId}</code></td>
              <td role="cell">
                <Button variant="ghost" className="wearbase-operation-icon" aria-label={`查看 ${item.requestId}`}
                  title="查看详情" onClick={() => onSelect(item)}>
                  <Eye size={16} aria-hidden="true" />
                </Button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}

function AuditDetail({ item, onClose }: { item: AuditEventItem; onClose: () => void }) {
  return (
    <OperationDrawer title="审计详情" onClose={onClose}>
      <dl className="audit-entry">
        <div><dt>事件 ID</dt><dd><code>{item.eventId}</code></dd></div>
        <div><dt>关联 ID</dt><dd><code>{item.requestId}</code></dd></div>
        <div><dt>操作</dt><dd>{methodLabels[item.method]}</dd></div>
        <div><dt>结果</dt><dd>{outcomeLabels[item.outcome]}</dd></div>
        <div><dt>业务码</dt><dd>{item.businessCode}</dd></div>
        <div><dt>操作者 ID</dt><dd>{item.actorUserId || "未认证"}</dd></div>
        <div><dt>时间</dt><dd><time dateTime={item.occurredAt}>{eventTime.format(new Date(item.occurredAt))}</time></dd></div>
      </dl>
    </OperationDrawer>
  );
}

export function AuditEvents() {
  const [params] = useSearchParams();
  const incidents = params.get("tab") === "incidents";
  return (
    <>
      <PageHeader title="审计记录" />
      <RateLimitAlert />
      {incidents && <nav className="wearbase-operations-tabs" aria-label="审计视图">
        <Link to="." aria-current={incidents ? undefined : "page"}>操作记录</Link>
        <Link to="?tab=incidents" aria-current={incidents ? "page" : undefined}>故障事件</Link>
      </nav>}
      {incidents ? <IncidentEvents /> : <AuditHistory />}
    </>
  );
}

function AuditHistory() {
  const queryClient = useQueryClient();
  const { blocked } = useRateLimit();
  const [draft, setDraft] = useState(emptyFilters);
  const [filters, setFilters] = useState(emptyFilters);
  const [pageHistory, setPageHistory] = useState<Array<string | undefined>>([undefined]);
  const [validation, setValidation] = useState<string | null>(null);
  const [selected, setSelected] = useState<AuditEventItem>();
  const beforeEventId = pageHistory[pageHistory.length - 1];
  const queryKey = useSessionQueryKey(["audit-events", JSON.stringify(filters), beforeEventId ?? ""]);
  const params = { ...filters, beforeEventId };
  const query = useQuery({
    queryKey,
    queryFn: () => api.listAuditEvents(params),
    retry: false,
  });

  function retry() {
    void queryClient.fetchQuery({
      queryKey, queryFn: () => api.listAuditEvents(params, { manual: true }), staleTime: 0,
    }).catch(() => {});
  }

  function search(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const from = draft.fromTime ? new Date(draft.fromTime) : undefined;
    const to = draft.toTime ? new Date(draft.toTime) : undefined;
    if ((from && !Number.isFinite(from.getTime())) || (to && !Number.isFinite(to.getTime())) ||
        (from && to && from >= to)) {
      setValidation("请选择有效的时间范围，结束时间必须晚于开始时间。");
      return;
    }
    setValidation(null);
    setPageHistory([undefined]);
    const applied = {
      ...draft,
      requestId: draft.requestId?.trim() || undefined,
      actorUserId: draft.actorUserId || undefined,
      fromTime: from?.toISOString(),
      toTime: to?.toISOString(),
    };
    if (pageHistory.length === 1 && JSON.stringify(applied) === JSON.stringify(filters)) {
      retry();
    } else {
      setFilters(applied);
    }
  }

  if (query.error instanceof ApiError && query.error.isPermissionDenied()) return <ForbiddenPage />;

  return (
    <>
      <form className="card audit-filter" aria-label="筛选审计记录" onSubmit={search}>
        <div className="card__body">
          {validation ? <Alert kind="error">{validation}</Alert> : null}
          <div className="audit-filter__fields">
            <Field label="关联 ID" htmlFor="audit-request-id">
              <input id="audit-request-id" className="input" maxLength={128} value={draft.requestId ?? ""}
                onChange={(event) => setDraft({ ...draft, requestId: event.target.value })} />
            </Field>
            <Field label="操作者 ID" htmlFor="audit-actor">
              <input id="audit-actor" className="input" maxLength={255} value={draft.actorUserId ?? ""}
                onChange={(event) => setDraft({ ...draft, actorUserId: event.target.value })} />
            </Field>
            <Field label="操作" htmlFor="audit-method">
              <select id="audit-method" className="select" value={draft.method}
                onChange={(event) => setDraft({ ...draft, method: event.target.value as AuditMethod })}>
                {Object.entries(methodLabels).map(([method, label]) => <option key={method} value={method}>{label}</option>)}
              </select>
            </Field>
            <Field label="结果" htmlFor="audit-outcome">
              <select id="audit-outcome" className="select" value={draft.outcome}
                onChange={(event) => setDraft({ ...draft, outcome: event.target.value as AuditOutcome })}>
                {Object.entries(outcomeLabels).map(([outcome, label]) => <option key={outcome} value={outcome}>{label}</option>)}
              </select>
            </Field>
            <Field label="开始时间" htmlFor="audit-from">
              <input id="audit-from" className="input" type="datetime-local" value={draft.fromTime ?? ""}
                onChange={(event) => setDraft({ ...draft, fromTime: event.target.value })} />
            </Field>
            <Field label="结束时间（不含）" htmlFor="audit-to">
              <input id="audit-to" className="input" type="datetime-local" value={draft.toTime ?? ""}
                onChange={(event) => setDraft({ ...draft, toTime: event.target.value })} />
            </Field>
          </div>
          <Button type="submit" disabled={blocked} loading={query.isFetching}>查询</Button>
          <Button variant="secondary" onClick={() => {
            setValidation(null);
            setDraft(emptyFilters);
            setFilters(emptyFilters);
            setPageHistory([undefined]);
          }}>清除筛选</Button>
        </div>
      </form>
      <ListState loading={query.isLoading} error={query.error} onRetry={retry}>
        <AuditEntries items={query.data?.items ?? []} onSelect={setSelected} />
        {pageHistory.length > 1 || query.data?.nextBeforeEventId ? (
          <nav className="audit-pages" aria-label="审计记录分页">
            <Button variant="secondary" disabled={blocked || pageHistory.length === 1}
              onClick={() => setPageHistory(pageHistory.slice(0, -1))}>上一页</Button>
            <Button variant="secondary" disabled={blocked || !query.data?.nextBeforeEventId}
              onClick={() => {
                if (query.data?.nextBeforeEventId) setPageHistory([...pageHistory, query.data.nextBeforeEventId]);
              }}>下一页</Button>
          </nav>
        ) : null}
      </ListState>
      {selected ? <AuditDetail item={selected} onClose={() => setSelected(undefined)} /> : null}
    </>
  );
}

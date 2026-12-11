import { useState, type FormEvent } from "react";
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

const methodLabels: Record<AuditMethod, string> = {
  AUDIT_METHOD_UNSPECIFIED: "全部操作",
  AUDIT_METHOD_ASSIGN_ROLE: "分配用户角色",
  AUDIT_METHOD_SET_ROLE_PERMISSIONS: "修改角色权限",
  AUDIT_METHOD_SET_STEP_UP_POLICY: "保存二次验证策略",
  AUDIT_METHOD_SET_STORAGE_CONFIG: "保存对象存储配置",
  AUDIT_METHOD_SET_NOTIFICATION_CONFIG: "保存通知渠道配置",
};

const outcomeLabels: Record<AuditOutcome, string> = {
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

function AuditEntries({ items }: { items: AuditEventItem[] }) {
  if (items.length === 0) return <EmptyState title="当前范围内没有审计记录" />;
  return (
    <ul className="audit-entries" aria-label="审计结果">
      {items.map((item) => (
        <li key={item.eventId} className="card">
          <dl className="card__body audit-entry">
            <div><dt>操作</dt><dd>{methodLabels[item.method]}</dd></div>
            <div><dt>结果</dt><dd>{outcomeLabels[item.outcome]} <span className="mono">{item.businessCode}</span></dd></div>
            <div><dt>操作者 ID</dt><dd>{item.actorUserId || "未认证"}</dd></div>
            <div><dt>时间</dt><dd><time dateTime={item.occurredAt}>{eventTime.format(new Date(item.occurredAt))}</time></dd></div>
            <div className="audit-entry__request"><dt>关联 ID</dt><dd className="mono">{item.requestId}</dd></div>
          </dl>
        </li>
      ))}
    </ul>
  );
}

export function AuditEvents() {
  const queryClient = useQueryClient();
  const { blocked } = useRateLimit();
  const [draft, setDraft] = useState(emptyFilters);
  const [filters, setFilters] = useState(emptyFilters);
  const [pageHistory, setPageHistory] = useState<Array<string | undefined>>([undefined]);
  const [validation, setValidation] = useState<string | null>(null);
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
      <PageHeader title="审计记录" />
      <RateLimitAlert />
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
        <AuditEntries items={query.data?.items ?? []} />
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
    </>
  );
}

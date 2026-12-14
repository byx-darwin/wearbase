import { Activity, ChevronRight } from "lucide-react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { api } from "../api";
import type { ListEventsRequest, Role, User } from "../api/types";
import { useSessionQueryKey } from "../auth/queryKeys";
import { hasPermission, useSession } from "../auth/session";
import { RateLimitAlert } from "../components/RateLimitNotice";
import { useAllPages } from "../lib/useAllPages";
import { methodLabels, outcomeLabels } from "./AuditEvents";

const recentEvents: ListEventsRequest = {
  requestId: undefined,
  actorUserId: undefined,
  method: "AUDIT_METHOD_UNSPECIFIED",
  outcome: "AUDIT_OUTCOME_UNSPECIFIED",
  fromTime: undefined,
  toTime: undefined,
  pageSize: 3,
  beforeEventId: undefined,
};
const eventTime = new Intl.DateTimeFormat("zh-CN", { dateStyle: "short", timeStyle: "short" });
const formatCount = new Intl.NumberFormat("zh-CN");

interface Metric {
  label: string;
  value?: number;
  detail: string;
  error: boolean;
  retry: () => void;
}

export function AdminHome() {
  const { session } = useSession();
  const queryClient = useQueryClient();
  const canReadUsers = hasPermission(session, "user:read");
  const canReadRoles = hasPermission(session, "role:read");
  const canReadAudit = hasPermission(session, "audit:read");
  const canReview = hasPermission(session, "access:review");
  const usersKey = useSessionQueryKey(["users"]);
  const rolesKey = useSessionQueryKey(["roles"]);
  const auditKey = useSessionQueryKey(["dashboard-recent-audit"]);
  const users = useAllPages<User>(usersKey,
    (token, size, manual) => api.listUsers(token, size, { manual }), { enabled: canReadUsers });
  const roles = useAllPages<Role>(rolesKey,
    (token, size, manual) => api.listRoles(token, size, { manual }), { enabled: canReadRoles });
  const audit = useQuery({
    queryKey: auditKey,
    queryFn: () => api.listAuditEvents(recentEvents),
    enabled: canReadAudit,
    retry: false,
    refetchOnMount: false,
    refetchOnReconnect: false,
    retryOnMount: false,
  });

  const metrics: Metric[] = [];
  const userMetric = { error: users.isError, retry: () => void users.refetchManual() };
  if (canReadUsers) {
    metrics.push(
      { label: "用户总数", value: users.data?.length, detail: "当前工作空间", ...userMetric },
      { label: "正常账号", value: users.data?.filter(({ status }) => status === "ACTIVE").length, detail: "已开通账号", ...userMetric },
    );
  }
  if (canReadRoles) {
    metrics.push({ label: "现有角色", value: roles.data?.length, detail: "当前工作空间", error: roles.isError, retry: () => void roles.refetchManual() });
  }

  const tasks = [
    { visible: canReview, label: "开通申请", detail: "核对员工开通申请", path: "/admin/access/review" },
    { visible: canReadUsers, label: "成员账号", detail: "查看成员状态及角色", path: "/admin/users" },
    { visible: canReadRoles, label: "角色权限", detail: "查看与复核角色配置", path: "/admin/roles" },
  ].filter(({ visible }) => visible);
  const events = audit.data?.items ?? [];
  const recentLogins = [...(users.data ?? [])]
    .flatMap(user => user.lastLoginAt ? [{ ...user, lastLoginAt: user.lastLoginAt }] : [])
    .sort((left, right) => right.lastLoginAt.localeCompare(left.lastLoginAt))
    .slice(0, 3);


  function retryAudit() {
    void queryClient.fetchQuery({
      queryKey: auditKey,
      queryFn: () => api.listAuditEvents(recentEvents, { manual: true }),
      staleTime: 0,
    }).catch(() => {});
  }

  return (
    <div className="wb-dashboard">
      <RateLimitAlert />
      {metrics.length > 0 ? (
        <dl className="wb-dashboard__metrics" aria-label="工作台指标">
          {metrics.map(({ label, value, detail, error, retry }) => (
            <div key={label} className="wb-dashboard__metric">
              <dt>{label}</dt>
              <dd>{value === undefined ? <span className="wb-dashboard__metric-empty" aria-label={error ? "统计不可用" : "正在加载"}>—</span> : formatCount.format(value)}</dd>
              <small>{error ? <button className="wb-text-action" type="button" onClick={retry}>重新加载{label}</button> : detail}</small>
            </div>
          ))}
        </dl>
      ) : null}
      <div className="wb-dashboard__columns">
        {canReadAudit || canReadUsers ? <section className="wb-dashboard__panel" aria-labelledby="wb-dashboard-activity-title">
          <header className="wb-dashboard__panel-head">
            <h2 id="wb-dashboard-activity-title">{canReadAudit ? "最近活动" : "登录活动"}</h2>
            {canReadAudit ? <Link to="/admin/audit">查看审计记录</Link> : null}
          </header>
          {canReadAudit ? (
            <>
              {audit.isPending ? <p className="wb-dashboard__state" role="status">正在加载最近活动。</p> : null}
              {audit.isError ? (
                <p className="wb-dashboard__state" role="alert">
                  最近活动加载失败。 <button type="button" className="wb-text-action" onClick={retryAudit}>重试</button>
                </p>
              ) : null}
              {audit.isSuccess && events.length === 0 ? <p className="wb-dashboard__state">暂无操作记录。</p> : null}
              {events.map((event) => (
                <div className="wb-dashboard__row" key={event.eventId}>
                  <span className="wb-dashboard__activity-icon"><Activity size={15} aria-hidden="true" /></span>
                  <div><b>{methodLabels[event.method]}</b><small>{event.actorUserId || "未认证"} · {outcomeLabels[event.outcome]}</small></div>
                  <time dateTime={event.occurredAt}>{eventTime.format(new Date(event.occurredAt))}</time>
                </div>
              ))}
            </>
          ) : (
            <>
              {users.isLoading ? <p className="wb-dashboard__state">正在加载登录活动。</p> : null}
              {users.isError ? <p className="wb-dashboard__state" role="alert">登录活动加载失败。
                <button type="button" className="wb-text-action" onClick={userMetric.retry}>重试</button>
              </p> : null}
              {users.isSuccess && recentLogins.length === 0 ? <p className="wb-dashboard__state">暂无登录活动。</p> : null}
              {recentLogins.map(({ userId, displayName, lastLoginAt }) => (
                <div className="wb-dashboard__row" key={userId}>
                  <span className="wb-dashboard__activity-icon"><Activity size={15} aria-hidden="true" /></span>
                  <b>{displayName || userId}</b>
                  <time dateTime={lastLoginAt}>{eventTime.format(new Date(lastLoginAt))}</time>
                </div>
              ))}
            </>
          )}
        </section> : null}
        {tasks.length ? (
          <section className="wb-dashboard__panel" aria-labelledby="wb-dashboard-tasks-title">
            <header className="wb-dashboard__panel-head"><h2 id="wb-dashboard-tasks-title">待处理事项</h2></header>
            {tasks.map(({ label, detail, path }) => (
              <Link key={path} to={path} className="wb-dashboard__row wb-dashboard__task">
                <div><b>{label}</b><small>{detail}</small></div><ChevronRight size={16} aria-hidden="true" />
              </Link>
            ))}
          </section>
        ) : null}
      </div>
    </div>
  );
}

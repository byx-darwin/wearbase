import { useRef, useCallback, useEffect, useLayoutEffect, useState } from "react";
import { useIsFetching } from "@tanstack/react-query";
import { useSessionQueryKey } from "../../auth/queryKeys";
import { Clock3, RotateCw } from "lucide-react";
import { Navigate, useLocation, useNavigate } from "react-router-dom";
import { monitoring, resolveAdminNavigation, type MonitorPage } from "../../adminNavigation";
import { useMenuRules } from "../../auth/menuRules";
import { useSession, hasPermission } from "../../auth/session";
import { Button } from "../../components/Button";
import { RateLimitAlert } from "../../components/RateLimitNotice";
import { ForbiddenPage } from "../errors/ForbiddenPage";
import { NotFoundPage } from "../errors/NotFoundPage";
import { OperationDrawer } from "../integrations/OperationDrawer";
import { IncidentEvents } from "../IncidentEvents";
import { Alerts } from "./Alerts";
import { Endpoints, Overview, Dependency } from "./Metrics";
import { Explorer } from "./Explorer";
import { audiences, Context, time, timeRange, type Range, type Selection } from "./shared";
import "../integrations/operations.css";
import "./monitor.css";

type Snapshot = { fixed?: boolean; selection: Selection; range: Range; top?: number; previous?: MonitorPage };
const base = "/admin/monitor";
const localValue = (iso: string) => {
  const d = new Date(iso);
  return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
};

function CustomRange({ range, apply, close }: { range: Range; apply: (value: Range) => void; close: () => void }) {
  const [error, setError] = useState(false);
  return <OperationDrawer title="自定义时间范围" onClose={close}>
    <form className="mon-form" onSubmit={e => {
      e.preventDefault();
      const values = new FormData(e.currentTarget);
      const from = Date.parse(String(values.get("from"))), to = Date.parse(String(values.get("to")));
      if (!Number.isFinite(from + to) || to > Date.now() || to - from < 60_000 || to - from > 3_600_000) {
        setError(true); return;
      }
      apply({ from: new Date(from).toISOString(), to: new Date(to).toISOString() });
    }}>
      <label>开始时间<input type="datetime-local" name="from" required defaultValue={localValue(range.from)} /></label>
      <label>结束时间<input type="datetime-local" name="to" required defaultValue={localValue(range.to)} /></label>
      <small>按浏览器本地时间查询已结束的 1 至 60 分钟。</small>
      {error && <p role="alert">请选择有效的起止时间。</p>}
      <Button type="submit">应用范围</Button>
    </form>
  </OperationDrawer>;
}

export default function Monitor() {
  const { session } = useSession();
  return <Workspace key={JSON.stringify([session?.sessionId, session?.permissions])} />;
}

function Workspace() {
  const { session } = useSession();
  const rules = useMenuRules();
  const location = useLocation();
  const route = monitoring.find(m => base + "/" + m.path === location.pathname.replace(/\/$/, ""));
  const can = (page: MonitorPage) => monitoring.some(m => page === m.path && hasPermission(session, m.permission));
  const [history] = useState(() => new Map<string, Snapshot>());
  const lastTime = useRef<Pick<Snapshot,"range"|"fixed"> | undefined>(undefined);
  if (!route) {
    if (location.pathname.replace(/\/$/, "") !== base) return <NotFoundPage />;
    if (rules.isLoading) return <div role="status">正在加载监控菜单…</div>;
    const first = resolveAdminNavigation(rules.data?.items ?? []).flatMap(group => group.items).find(item =>
      !item.hidden && monitoring.some(m => item.to === base + "/" + m.path && can(m.path)));
    return first ? <Navigate replace to={first.to} /> : <ForbiddenPage />;
  }
  if (!can(route.path)) return <ForbiddenPage />;
  return <Screen key={location.state?.monitorKey || location.key} route={route} history={history} lastTime={lastTime} can={can} />;
}

function Screen({ route, history, can, lastTime }: {
  lastTime: React.RefObject<Pick<Snapshot,"range"|"fixed"> | undefined>;
  route: typeof monitoring[number]; history: Map<string, Snapshot>; can: (p: MonitorPage) => boolean;
}) {
  const location = useLocation();
  const navigate = useNavigate();
  const { path: page, label } = route;
  // Only the opaque history key enters browser state. Filters and target IDs live in this session subtree.
  const key = location.state?.monitorKey || location.key;
  const [initial] = useState<Snapshot | undefined>(() => history.get(key) ??
    (lastTime.current ? { ...lastTime.current, selection:{} } : undefined));
  const [selection, setSelection] = useState<Selection>(initial?.selection ?? {});
  const [range, setRange] = useState(initial?.range ?? timeRange());
  const [refresh, setRefresh] = useState(0);
  const [manual, setManual] = useState(false);
  const [auto, setAuto] = useState(page === "overview" && !initial?.fixed ? 60 : 0);
  const [denied, setDenied] = useState(false);
  const [lastRead, markRead] = useState(0);
  const reading = useIsFetching({ queryKey: useSessionQueryKey(["monitor"]) });
  const deny = useCallback(() => {
    setDenied(true);
    setAuto(0);
    history.clear();
  }, [history]);
  const [custom, setCustom] = useState(false);
  const [fixed, setFixed] = useState(initial?.fixed ?? false);
  const pause = useCallback(() => setAuto(0), []);
  const minutes = (Date.parse(range.to) - Date.parse(range.from)) / 60000;
  const timed = page !== "alerts" && page !== "incidents";
  const update = (patch: Selection) => {
    if (patch.offset) pause();
    setSelection(prev => ({ ...prev, ...patch }));
  };
  const apply = (value: Range, isFixed = false) => {
    setRange(value); setFixed(isFixed); setManual(true); setCustom(false); update({ offset: 0 });
    if (isFixed) pause();
  };
  useEffect(() => {
    if (!auto || fixed || custom || selection.rootSpanId) return;
    const id = window.setInterval(() => {
      if (document.hidden || document.querySelector("dialog[open]") || document.activeElement?.matches("input,select")) return;
      setManual(false); setRange(timeRange(Date.now(), minutes));
    }, auto * 1000);
    return () => window.clearInterval(id);
  }, [auto, minutes, fixed, custom, selection.rootSpanId]);

  useLayoutEffect(() => {
    if (denied) return;
    if (history.size > 30) history.delete(history.keys().next().value!);
    lastTime.current = { range, fixed };
    history.set(key, { ...initial, selection, range, fixed });
    return () => { const saved = history.get(key); if (saved) saved.top = window.scrollY; };
  }, [history, initial, key, selection, range, fixed, denied, lastTime]);
  useEffect(() => {
    if (!initial?.top) return;
    const node = document.querySelector(".wb-main");
    if (!node || typeof ResizeObserver !== "function") return;
    const observer = new ResizeObserver(() => {
      if (document.documentElement.scrollHeight >= initial.top! + innerHeight) {
        window.scrollTo(0, initial.top!); observer.disconnect();
      }
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, [initial]);

  function go(next: MonitorPage, values: Selection = {}, nextRange = range) {
    if (!can(next)) return;
    const monitorKey = crypto.randomUUID();
    history.set(monitorKey, { selection: values, range: nextRange, fixed: fixed || nextRange !== range, previous: page });
    navigate(base + "/" + next + (values.incidentId ? "?id=" + encodeURIComponent(values.incidentId) : ""),
      { state: { monitorKey } });
  }
  const zoom = (at: number) => {
    if (minutes <= 1) return;
    const size = Math.min(5, Math.max(1, Math.floor(minutes / 2)));
    const to = Math.min(Date.parse(range.to), Math.max(Date.parse(range.from) + size * 60000, at + size * 30000));
    apply(timeRange(to, size), true);
  };
  if (denied) return <ForbiddenPage />;
  return <Context.Provider value={{ range, refresh, manual, selection, update, go, can, zoom, pause, deny, markRead,
    back: target => initial?.previous === target ? navigate(-1) : go(target) }}>
    <div className="wb-monitor">
      <div className="mon-title">
        <div><h1>{label}</h1>{timed && <small><Clock3 size={14} />
          {new Date(range.from).toLocaleString("zh-CN", { hour12: false })} – {new Date(range.to).toLocaleTimeString("zh-CN", { hour12: false })}
          {" · "}{Intl.DateTimeFormat().resolvedOptions().timeZone} · Traceway
          {reading ? " · 查询中" : lastRead ? " · 最近读取 " + time(new Date(lastRead).toISOString()).slice(0,8) : ""}
        </small>}</div>
        {timed && <div className="mon-tools">
          {(page === "overview" || (page === "endpoints" && !selection.endpoint)) && can("endpoints") &&
            <select aria-label="调用范围" value={selection.audience ?? "all"} onChange={e => update({ audience: e.target.value, offset: 0 })}>
              {Object.entries(audiences).map(([id, name]) => <option key={id} value={id}>{name}</option>)}
            </select>}
          <select aria-label="时间范围" disabled={!!selection.rootSpanId} value={fixed || ![5,15,60].includes(minutes) ? "fixed" : minutes}
            onChange={e => e.target.value === "custom" ? setCustom(true) : apply(timeRange(Date.now(), Number(e.target.value)))}>
            <option value="5">近 5 分钟</option><option value="15">近 15 分钟</option><option value="60">近 1 小时</option>
            <option value="custom">自定义时间…</option><option hidden value="fixed">固定时间范围</option>
          </select>
          <select aria-label="自动刷新" disabled={!!selection.rootSpanId || !!selection.offset || fixed} value={auto} onChange={e => setAuto(Number(e.target.value))}>
            <option value="0">手动刷新</option>{[15,30,60].map(s => <option key={s} value={s}>每 {s} 秒</option>)}
          </select>
          <Button onClick={() => {
            if (!fixed && !selection.rootSpanId) apply(timeRange(Date.now(), minutes));
            setManual(true); setRefresh(n => n + 1);
          }}><RotateCw size={16} />刷新</Button>
        </div>}
      </div>
      <RateLimitAlert />
      {custom && <CustomRange range={range} close={() => setCustom(false)} apply={v => apply(v, true)} />}
      {page === "overview" && <Overview />}
      {page === "endpoints" && <Endpoints />}
      {(page === "postgres" || page === "redis") && <Dependency kind={page} />}
      {(page === "traces" || page === "logs") && <Explorer page={page} />}
      {page === "alerts" && <Alerts />}
      {page === "incidents" && <IncidentEvents />}
    </div>
  </Context.Provider>;
}

import { useQuery } from "@tanstack/react-query";
import { createContext, useContext, useState, type ReactNode } from "react";
import { type MonitorPage } from "../../adminNavigation";
import { ApiError } from "../../api/errors";
import { readMonitor, type MonitorMethod } from "../../api/monitor";
import { useSessionQueryKey } from "../../auth/queryKeys";
import { Button } from "../../components/Button";
import { ListState } from "../../components/ListState";
import type { MonitorQuery, MonitorResult, MonitorSpan } from "../../generated";

export type Range = Pick<MonitorQuery, "from" | "to">;
export type Selection = Partial<MonitorQuery> & { cursors?: Array<string | undefined>; endpoint?: string; selectedSpan?: string; related?: boolean; incidentId?: string };
export type MonitorContext = {
  range: Range;
  refresh: number;
  manual: boolean;
  selection: Selection;
  update: (patch: Selection) => void;
  go: (page: MonitorPage, selection?: Selection, range?: Range) => void;
  back: (page: MonitorPage) => void;
  zoom: (at: number) => void;
  can: (page: MonitorPage) => boolean;
  pause: () => void;
  deny: () => void;
  markRead: (timestamp: number) => void;
};
export const Context = createContext<MonitorContext | null>(null);
export function useMonitor() {
  const value = useContext(Context);
  if (!value) throw new Error("Monitor provider missing");
  return value;
}

export const requestPattern = "[0-9a-f]{32}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
export const validRequestId = new RegExp("^(?:" + requestPattern + ")$");
export const audiences: Record<string, string> = {
  all: "全服务", admin: "管理 Web", business: "业务 API", miniapp: "小程序", app: "App", device: "设备", other: "其他",
};
export const number = (n?: number, suffix = "") =>
  n == null || !Number.isFinite(n) ? "—" : n.toLocaleString("zh-CN", { maximumFractionDigits: n && n < 0.01 ? 5 : 2 }) + suffix;
export function time(iso?: string, date = false) {
  if (!iso || !Number.isFinite(Date.parse(iso))) return "—";
  const d = new Date(iso);
  return (date ? d.toLocaleDateString("zh-CN") + " " : "") +
    d.toTimeString().slice(0, 8) + "." + String(d.getMilliseconds()).padStart(3, "0");
}
export function timeRange(to = Date.now(), minutes = 15): Range {
  return { from: new Date(to - 60000 * minutes).toISOString(), to: new Date(to).toISOString() };
}
export function selectTrace(row: MonitorSpan, child = false): Selection {
  return { traceId: row.traceId, at: row.at, rootSpanId: child ? row.parentSpanId : row.spanId, selectedSpan: row.spanId };
}

const reasons: Record<string, string> = {
  no_data: "所选时间范围内没有数据", unavailable: "Traceway 暂时不可用", unsupported: "当前数据源不支持此查询",
  stale: "采集数据已过期，无法判断健康状态", not_configured: "尚未配置 Traceway 读取服务",
  not_sampled: "当前窗口没有采样记录", timeout: "Traceway 查询超时",
};
export function stateMessage(result: MonitorResult) {
  return reasons[result.state] ?? "当前没有可用数据";
}
export function available(result?: MonitorResult): result is MonitorResult & { state: "ok" | "partial" } {
  return !!result && ["ok", "partial"].includes(result.state);
}
export const limited = (result: MonitorResult) => result.truncated || result.state === "partial";
export function useRead(method: MonitorMethod, fields: Partial<MonitorQuery> = {}, enabled = true) {
  const { range, refresh, manual, pause, deny, markRead } = useMonitor();
  const [retry, setRetry] = useState(0);
  const body = { ...range, ...fields };
  const key = useSessionQueryKey(["monitor", method, JSON.stringify(body), refresh, retry]);
  const query = useQuery({
    queryKey: key, enabled, retry: false, gcTime: 0, retryOnMount: false, refetchOnWindowFocus: false, refetchOnReconnect: false,
    queryFn: async ({ signal }) => {
      try {
        const result = await readMonitor(method, body, { signal, manual: manual || retry > 0 });
        if (!signal.aborted && (available(result) || result.state === "no_data")) markRead(Date.now());
        return result;
      } catch (error) {
        if (!signal.aborted) {
          pause();
          if (error instanceof ApiError && error.httpStatus === 403) deny();
        }
        throw error;
      }
    },
  });
  return { ...query, retry: () => setRetry(n => n + 1) };
}

export function Result({ query, children, empty, paged }: {
  query: ReturnType<typeof useRead>; children: (data: MonitorResult) => ReactNode; empty?: string; paged?: boolean;
}) {
  const { selection, update } = useMonitor();
  const data = query.data;
  return <ListState loading={query.isLoading} error={query.error} onRetry={query.retry}>
    {data && (available(data) ? <>
      {limited(data) && <p className="mon-notice" role="status">仅返回部分数据，无法据此判断整体状态。</p>}
      {children(data)}
    </> : <Empty text={data.state === "no_data" && empty ? empty : stateMessage(data)} />)}
    {paged && data && <Pager offset={selection.offset} next={data.nextOffset} change={offset => update({offset})} />}
  </ListState>;
}
export function Empty({ text = "未找到匹配记录，请调整查询条件或时间范围" }: { text?: string }) {
  return <div className="mon-empty" role="status">{text}</div>;
}
export function Panel({ title, actions, children }: { title: ReactNode; actions?: ReactNode; children: ReactNode }) {
  return <section className="mon-panel"><div className="mon-head"><h2>{title}</h2>{actions}</div>{children}</section>;
}
export function Grid({ headings, rows, label }: { headings: string[]; rows: ReactNode[][]; label: string }) {
  return rows.length ? <div className="mon-scroll">
    <table aria-label={label}><thead><tr>{headings.map((h, i) => <th key={i} scope="col">{h}</th>)}</tr></thead>
      <tbody>{rows.map((row, i) => <tr key={i}>{row.map((cell, j) =>
        <td key={j} data-label={headings[j]}>{cell}</td>)}</tr>)}</tbody>
    </table>
  </div> : <Empty />;
}
export function Fields({ data }: { data: [string, ReactNode][] }) {
  return <dl className="mon-fields">{data.map(([key, value]) =>
    <div key={key}><dt>{key}</dt><dd>{value == null || value === "" ? "—" : value}</dd></div>)}</dl>;
}
export function Pager({ offset = 0, next, change, size = 10 }: {
  offset?: number; next: number; size?: number; change: (offset: number) => void;
}) {
  return offset || next ? <nav className="mon-pager" aria-label="监控列表分页">
    <small>第 {Math.floor(offset / size) + 1} 页</small>
    <Button variant="secondary" disabled={!offset} onClick={() => change(Math.max(0, offset - size))}>上一页</Button>
    <Button variant="secondary" disabled={next <= offset} onClick={() => change(next)}>下一页</Button>
  </nav> : null;
}

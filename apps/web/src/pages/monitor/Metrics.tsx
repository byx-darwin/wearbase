import { useQuery } from "@tanstack/react-query";
import { Activity, ArrowLeft, Clock3, Database, Gauge, Layers, Timer, TriangleAlert, type LucideIcon } from "lucide-react";
import { useState } from "react";
import { api } from "../../api";
import { ApiError } from "../../api/errors";
import { useSessionQueryKey } from "../../auth/queryKeys";
import { Button } from "../../components/Button";
import { ListState } from "../../components/ListState";
import type { MonitorPoint, MonitorResult } from "../../generated";
import { incidentStatuses } from "../IncidentEvents";
import { Chart, type Line, type PlotPoint } from "./Chart";
import { available, audiences, Empty, Grid, limited, number, Panel, Result, selectTrace,
  stateMessage, time, useMonitor, useRead } from "./shared";

type Kind = "postgres" | "redis";
const latency: Line[] = [["P50", p => p.p50Ms, 0], ["P95", p => p.p95Ms, 1], ["P99", p => p.p99Ms, 2]];
const errors: Line[] = [
  ["4xx", p => p.count && p.clientErrors != null ? p.clientErrors / p.count * 100 : undefined, 2],
  ["5xx", p => p.errorRatePct, 3],
];
const memory = (p: MonitorPoint) => p.memoryBytes == null ? undefined : p.memoryBytes / 1048576;
function Stats({ values }: { values: [LucideIcon, string, string, string][] }) {
  return <dl className="mon-stats">{values.map(([Icon, name, value, note]) => <div key={name}>
    <dt><Icon size={16} />{name}</dt><dd>{value}</dd><small>{note}</small></div>)}</dl>;
}
function HttpStats({ result, children }: { result: MonitorResult; children?: React.ReactNode }) {
  const { summary: s, series } = result;
  if (!s) return <Empty text="当前窗口缺少可用汇总" />;
  const rates = series.flatMap(p => p.qps == null ? [] : [p.qps]);
  return <>
    <Stats values={[
      [Activity,"请求量",number(s.count),"4xx 请求　" + number(s.clientErrors)],
      [Gauge,"QPS",number(s.qps),"分钟峰值　" + number(rates.length ? Math.max(...rates) : undefined)],
      [Timer,"P95 耗时",number(s.p95Ms," ms"),"P50　" + number(s.p50Ms," ms")],
      [Clock3,"P99 耗时",number(s.p99Ms," ms"),"平均　" + number(s.avgMs," ms")],
      [TriangleAlert,"5xx 错误率",number(s.errorRatePct,"%"),"5xx 请求　" + number(s.serverErrors)],
    ]} />
    <div className="mon-duo">
      <Chart title="请求速率 · 次/秒" series={series} lines={[["QPS",p => p.qps,0]]} />
      <Chart title="接口耗时 · ms" series={series} lines={latency} suffix=" ms" />
      <Chart title="错误率" series={series} lines={errors} suffix="%" />
      {children ?? <Chart title="请求量 · 每分钟" series={series} lines={[["请求数",p => p.count,1]]} />}
    </div>
  </>;
}

type Read = ReturnType<typeof useRead>;
function DependencySummary({ kind, query }: { kind: Kind; query: Read }) {
  const { go } = useMonitor();
  const pg = kind === "postgres", Icon = pg ? Database : Layers;
  const value = query.data?.summary;
  return <button className="mon-dep" onClick={() => go(kind)}>
    <Icon size={20} /><b>{pg ? "PostgreSQL" : "Redis"}</b>
    <span>{query.error ? "读取失败" : !query.data ? "查询中" : !available(query.data) ? stateMessage(query.data) :
      !value || limited(query.data) ? "数据不完整" :
      "平均探测 " + number(value.avgMs," ms") + " · 失败率 " + number(value.failureRatePct,"%")}</span>
  </button>;
}
function dependencyTrend(pg?: MonitorResult, redis?: MonitorResult) {
  const points = new Map<string, PlotPoint>();
  const lines: Line[] = [];
  for (const [key, data] of [["postgres",pg],["redis",redis]] as const) {
    if (!available(data) || !data.series.length) continue;
    const isPg = key === "postgres";
    lines.push(isPg ? ["PostgreSQL", p => p.avgMs, 1] : ["Redis", p => p.redisAverage, 0]);
    for (const p of data.series) {
      const row = points.get(p.at) ?? { at: p.at } as PlotPoint;
      if (isPg) row.avgMs = p.avgMs;
      else row.redisAverage = p.avgMs;
      points.set(p.at, row);
    }
  }
  return lines.length ? <Chart title="依赖探测 · ms" series={Array.from(points.values())} lines={lines} suffix=" ms" /> : undefined;
}

function RecentIncidents() {
  const { go, refresh, manual, deny } = useMonitor();
  const [retry, setRetry] = useState(0);
  const key = useSessionQueryKey(["incidents", "summary", refresh, retry]);
  const query = useQuery({
    queryKey: key, queryFn: ({signal}) => api.listIncidents(
      { beforeId: undefined, status: undefined, requestId: undefined }, { manual: manual || retry > 0, signal }
    ).catch(error => {
      if (!signal.aborted && error instanceof ApiError && error.httpStatus === 403) deny();
      throw error;
    }),
    retry: false, gcTime: 0,
  });
  return <Panel title="最近故障 · 全站" actions={<button onClick={() => go("incidents")}>查看全部</button>}>
    <ListState loading={query.isLoading} error={query.error} onRetry={() => setRetry(n => n + 1)}>
      <Grid label="最近故障" headings={["发生时间","故障摘要","处理状态","详情"]}
        rows={(query.data?.items ?? []).slice(0,3).map(i => [
          time(i.createdAt,true), i.summary, incidentStatuses[i.status],
          <button onClick={() => go("incidents",{ incidentId: i.id })}>查看详情</button>,
        ])} />
    </ListState>
  </Panel>;
}
export function Overview() {
  const { selection, can } = useMonitor();
  const audience = selection.audience ?? "all";
  const http = useRead(audience === "all" ? "GetOverview" : "GetEndpoint", { audience });
  const pg = useRead("GetDependency", { kind:"postgres" }, can("postgres"));
  const redis = useRead("GetDependency", { kind:"redis" }, can("redis"));
  return <>
    <Result query={http}>{r => <HttpStats result={r}>{dependencyTrend(pg.data,redis.data)}</HttpStats>}</Result>
    <div className="mon-split">
      {can("endpoints") && <Ranking short />}
      {(can("postgres") || can("redis")) && <Panel title="依赖与采集状态" actions={<small>全站</small>}>
        {can("postgres") && <DependencySummary kind="postgres" query={pg} />}
        {can("redis") && <DependencySummary kind="redis" query={redis} />}
        <div className="mon-dep"><Activity size={20} /><b>Traceway</b>
          <span>{available(http.data) && !http.error ? "查询成功 " + time(new Date(http.dataUpdatedAt).toISOString()) : "未取得汇总"}</span>
        </div>
      </Panel>}
    </div>
    {can("incidents") && <RecentIncidents />}
  </>;
}

function Ranking({ short = false }: { short?: boolean }) {
  const { go, update, selection } = useMonitor();
  const { audience = "all", offset = 0, rpc, status } = selection;
  const size = 10;
  const ranking = useRead("ListEndpoints", { audience, rpc, status, offset, limit: size });
  return <Panel title={short ? "慢接口排行" : "接口排行"} actions={short ?
    <button onClick={() => go("endpoints",{ audience })}>查看全部</button> : <small>按 P95 降序</small>}>
    {!short && <form className="mon-tools mon-filter" onSubmit={e => {
      e.preventDefault();
      const data = new FormData(e.currentTarget);
      update({ rpc: String(data.get("rpc")).trim(), status: String(data.get("status")), offset: 0 });
    }}>
      <input name="rpc" aria-label="接口名称" maxLength={160} defaultValue={rpc} placeholder="按接口名称搜索" />
      <select name="status" aria-label="接口状态" defaultValue={status}>
        <option value="">全部接口</option><option value="4xx">出现 4xx</option><option value="5xx">出现 5xx</option>
      </select>
      <Button type="submit" variant="secondary">查询</Button>
    </form>}
    <Result query={ranking} paged={!short}>{r => <>
      <Grid label="接口排行" headings={short ? ["接口","请求量","P95","5xx 错误率"] :
        ["接口","调用端","请求量","QPS","P95","P99","5xx 错误率"]}
        rows={r.items.map(item => [
          <button onClick={() => go("endpoints", { audience, endpoint:item.rpc })}>{item.rpc}</button>,
          ...(!short ? [audiences[item.audience] ?? item.audience] : []),
          number(item.count) + ((item.count ?? 0) < 100 ? " · 小样本" : ""),
          ...(!short ? [number(item.qps)] : []),
          number(item.p95Ms," ms"), ...(!short ? [number(item.p99Ms," ms")] : []), number(item.errorRatePct,"%"),
        ])} />
    </>}</Result>
  </Panel>;
}
function Endpoint({ rpc }: { rpc: string }) {
  const { can, go, back, selection } = useMonitor();
  const audience = selection.audience ?? "all";
  const query = useRead("GetEndpoint", { rpc, audience });
  return <>
    <Panel title={rpc} actions={<div className="mon-tools">
      <button onClick={() => back("endpoints")}><ArrowLeft size={16} />接口列表</button>
      {can("traces") && <Button variant="secondary" onClick={() => go("traces",{ rpc })}>查看调用链</Button>}
    </div>}><p className="mon-note">统计范围 · {audiences[audience]}</p></Panel>
    <Result query={query}>{r => <HttpStats result={r} />}</Result>
  </>;
}
export function Endpoints() {
  const { selection } = useMonitor();
  return selection.endpoint ? <Endpoint rpc={selection.endpoint} /> : <Ranking />;
}

function SlowSamples({ kind }: { kind: Kind }) {
  const { go, update, selection: { offset = 0, operation, minDurationMs } } = useMonitor();
  const query = useRead("ListSlowOperations", { kind, operation, minDurationMs, offset, limit:10 });
  const [input, setInput] = useState(operation ?? "");
  return <Panel title="慢操作样本" actions={<small>已采样 · 单次操作耗时降序</small>}>
    <form className="mon-tools mon-filter" onSubmit={e => {
      e.preventDefault();
      const value = new FormData(e.currentTarget).get("ms");
      update({ offset: 0, operation: input.trim(), minDurationMs: value ? Number(value) : undefined });
    }}>
      <input aria-label="操作" value={input} maxLength={160} onChange={e => setInput(e.target.value)}
        placeholder={kind === "postgres" ? "操作，如 SELECT" : "命令，如 GET"} />
      <input type="number" name="ms" aria-label="最小耗时" defaultValue={minDurationMs} min={0} max={3600000} step="any" placeholder="最小耗时 ms" />
      <Button type="submit" variant="secondary">查询</Button>
    </form>
    <Result query={query} paged empty="当前窗口没有匹配的已采样操作">{r => <>
      <Grid label="慢操作样本" headings={["操作","开始时间","耗时","关联接口","详情"]}
        rows={r.spans.map(s => [s.operation || s.name,time(s.at,true),number(s.durationMs," ms"),s.rpc || "—",
          s.parentSpanId ? <button onClick={() => go("traces",selectTrace(s,true))}>查看调用链</button> : "—"])} />
    </>}</Result>
  </Panel>;
}
export function Dependency({ kind }: { kind: Kind }) {
  const { can } = useMonitor();
  const pg = kind === "postgres";
  const query = useRead("GetDependency", {kind});
  return <>
    <Result query={query}>{({summary:s,series}) => s ? <>
      <Stats values={[
        [Timer,"平均探测",number(s.avgMs," ms"),number(s.count)+" 次探测"],
        [Activity,"失败率",number(s.failureRatePct,"%"),"失败 "+number(s.failures)+" 次"],
        [Database,"平均连接",number(s.connections),pg ? "当前数据库" : "共享实例"],
        [Gauge,"缓存命中率",number(s.cacheHitPct,"%"),pg ? "回滚 "+ number(s.rollbacksPerSec,"/s") : "淘汰 " + number(s.evictionsPerSec,"/s")],
        [Clock3,pg?"事务提交":"命令速率",number(pg?s.commitsPerSec:s.commandsPerSec,"/s"),pg ? "死锁 "+number(s.deadlocksPerSec,"/s") : "内存 "+number(memory(s)," MiB")],
      ]} />
      {!pg && s.connections == null && <p className="mon-notice">未取得 Redis INFO，实例字段暂不可用，保留 PING 探测。</p>}
      <div className="mon-duo">
        <Chart title="探测延迟 · ms" series={series} lines={[["平均",p => p.avgMs,0],...latency.slice(1)]} suffix=" ms" />
        {(pg || s.connections != null) && <>
          <Chart title="连接数" series={series} lines={[["平均连接",p => p.connections,1]]} />
          <Chart title="缓存命中率" series={series} lines={[["命中率",p => p.cacheHitPct,0]]} suffix="%" />
          {pg ? <>
            <Chart title="事务提交 · 次/秒" series={series} lines={[["提交",p => p.commitsPerSec,1]]} />
            <Chart title="事务回滚 · 次/秒" series={series} lines={[["回滚",p => p.rollbacksPerSec,2]]} />
            <Chart title="死锁 · 次/秒" series={series} lines={[["死锁",p => p.deadlocksPerSec,3]]} />
          </> : <>
            <Chart title="内存使用 · MiB" series={series} lines={[["内存",memory,1]]} suffix=" MiB" />
            <Chart title="命令速率 · 次/秒" series={series} lines={[["命令",p => p.commandsPerSec,0]]} />
            <Chart title="淘汰速率 · 次/秒" series={series} lines={[["淘汰",p => p.evictionsPerSec,2]]} />
          </>}
        </>}
      </div>
    </> : <Empty />}</Result>
    {can("traces") && <SlowSamples kind={kind} />}
  </>;
}

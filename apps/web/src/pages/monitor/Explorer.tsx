import { useState } from "react";
import { ArrowLeft, ListFilter } from "lucide-react";
import { Button } from "../../components/Button";
import type { MonitorLog, MonitorSpan } from "../../generated";
import { OperationDrawer } from "../integrations/OperationDrawer";
import { Empty, Fields, Grid, number, Panel, requestPattern, Result, selectTrace, time, useMonitor, useRead } from "./shared";

type Page = "logs" | "traces";
const kinds: Record<string,string> = { server:"服务端", http:"HTTP", postgres:"PostgreSQL", redis:"Redis" };
const color: Record<string,string> = { server:"#108467", http:"#108467", postgres:"#4579cf", redis:"#cb7b1a" };
function httpStatus(status?: number) {
  if (!status) return "—";
  const tone = status >= 500 ? "danger" : status >= 400 ? "warning" : status < 300 ? "success" : "muted";
  return <span className={"badge badge--" + tone}>HTTP {status}</span>;
}
function TraceWaterfall({ spans }: { spans: MonitorSpan[] }) {
  const { selection, update, can, go } = useMonitor();
  const [folded,setFolded] = useState(false);
  const [mobileDetails,setMobileDetails] = useState(false);
  const matched = spans.filter(s => s.traceId === selection.traceId);
  const roots = matched.filter(s => s.spanId === selection.rootSpanId && s.kind === "server");
  if (roots.length !== 1) return <Empty text="当前窗口无法确认唯一的根节点" />;
  const root = roots[0];
  const children = matched.filter(s => s.parentSpanId === root.spanId && s.spanId !== root.spanId &&
    (s.kind === "http" || ((s.kind === "postgres" || s.kind === "redis") && can(s.kind))));
  const visible = folded ? [root] : [root,...children];
  const active = visible.find(s => s.spanId === selection.selectedSpan) ?? root;
  const length = Math.max(.001,...visible.map(s => (s.offsetMs ?? 0) + (s.durationMs ?? 0)));
  const requestId = root.requestId || active.requestId;
  const share = root.durationMs && active.durationMs != null ? active.durationMs / root.durationMs * 100 : undefined;
  const fields = <Fields data={[["操作",active.operation || active.name],["开始时间",time(active.at,true)],
    ["开始偏移",number(active.offsetMs," ms")],["耗时",number(active.durationMs," ms")],
    ["占总耗时",number(share,"%")],["组件",kinds[active.kind]],
    ["节点 ID",active.spanId],["父节点 ID",active.parentSpanId],["Trace ID",root.traceId],["请求 ID",requestId]]} />;
  return <>
    <div className="mon-head"><h2>{root.rpc || root.operation || root.name}</h2>
      <small>{time(root.at,true)} · {httpStatus(root.httpStatus)} · {number(root.durationMs," ms")}</small>
    </div>
    <div className="mon-head">
      <h2>调用瀑布图</h2>
      {children.length > 0 && <button aria-expanded={!folded} onClick={() => setFolded(v => !v)}>
        {folded ? "展开子节点" : "收起子节点"}
      </button>}
    </div>
    <div className="mon-flow" aria-label="调用链瀑布图">
      {visible.map(s => <button key={s.spanId} aria-pressed={s.spanId === active.spanId}
        onClick={() => {
          update({selectedSpan:s.spanId});
          if (window.matchMedia?.("(max-width: 780px)").matches) setMobileDetails(true);
        }}>
        <span>{kinds[s.kind]} · {s.operation || s.name}{s.failed && " · 失败"}</span>
        <span className="mon-track">{s.durationMs != null && (s === root || s.offsetMs != null) &&
          <i style={{left: (s.offsetMs ?? 0)*100/length + "%", width:s.durationMs*100/length+"%",
            background:s.failed ? "#ce493e" : color[s.kind]}} />}</span>
        <span>{number(s.durationMs," ms")}</span>
      </button>)}
    </div>
    <div className="mon-wide">{fields}</div>
    {mobileDetails && <OperationDrawer title="调用节点" onClose={() => setMobileDetails(false)}>{fields}</OperationDrawer>}
    <div className="mon-tools">
      {can("logs") && <Button variant="secondary" onClick={() => go("logs",{traceId:root.traceId,requestId,related:true})}>关联日志</Button>}
      {can("incidents") && requestId && <Button variant="secondary" onClick={() => go("incidents",{requestId})}>关联故障</Button>}
    </div>
  </>;
}
function TraceDetail() {
  const { selection: {traceId,rootSpanId,at}, back } = useMonitor();
  const query = useRead("GetTrace",{traceId,rootSpanId,at});
  return <Panel title="调用链详情" actions={<button onClick={() => back("traces")}><ArrowLeft size={16}/>返回列表</button>}>
    <Result query={query} empty="当前窗口内未找到调用链，可能未采样或已过期">
      {r => <TraceWaterfall spans={r.spans} />}</Result>
  </Panel>;
}
function Filters({ page, close }: { page: Page; close?: () => void }) {
  const { selection:s, update } = useMonitor();
  const [reset, setReset] = useState(0);
  const logs = page === "logs";
  return <form key={reset} className={close ? "mon-form" : "mon-tools mon-filter mon-wide"} onSubmit={e => {
    e.preventDefault();
    const data = new FormData(e.currentTarget), get = (k:string) => String(data.get(k) ?? "").trim() || undefined;
    update({ offset:0, rpc:get("rpc"), requestId:get("requestId"), traceId:get("traceId"),
      ...(logs ? {severity:get("severity"),module:get("module"),event:get("event")} :
        {status:get("status"),minDurationMs:get("ms") ? Number(get("ms")) : undefined}) });
    close?.();
  }}>
    <input name="rpc" maxLength={160} aria-label="接口名" placeholder="接口名" defaultValue={s.rpc}/>
    {logs ? <>
      <select name="severity" aria-label="日志级别" defaultValue={s.severity}>
        <option value="">全部级别</option>{["INFO","WARN","ERROR"].map(level => <option key={level}>{level}</option>)}
      </select>
      <input name="module" aria-label="模块" maxLength={80} placeholder="模块" defaultValue={s.module}/>
      <input name="event" aria-label="事件" maxLength={100} placeholder="事件" defaultValue={s.event}/>
    </> : <>
      <select name="status" aria-label="HTTP 状态" defaultValue={s.status}>
        <option value="">全部状态</option>{["2xx","3xx","4xx","5xx"].map(code => <option key={code}>{code}</option>)}
      </select>
      <input name="ms" type="number" min={0} max={3600000} step="any" aria-label="最小耗时" placeholder="最小耗时 ms" defaultValue={s.minDurationMs}/>
    </>}
    <input name="requestId" aria-label="请求 ID" pattern={requestPattern} placeholder="请求 ID" defaultValue={s.requestId} readOnly={s.related}/>
    <input name="traceId" aria-label="Trace ID" pattern="[0-9a-f]{32}" placeholder="Trace ID" defaultValue={s.traceId} readOnly={s.related}/>
    <Button type="submit">查询</Button>
    <Button variant="secondary" onClick={() => {
      update({offset:0,rpc:undefined,status:undefined,minDurationMs:undefined,severity:undefined,module:undefined,
        event:undefined,...(s.related ? {} : {traceId:undefined,requestId:undefined})});
      setReset(n => n + 1);
      close?.();
    }}>重置</Button>
  </form>;
}
function LogDetail({ row, close }: { row: MonitorLog; close: () => void }) {
  const { can, go, selection, back } = useMonitor();
  const {traceId,requestId} = row;
  return <OperationDrawer title="日志详情" onClose={close}>
    <Fields data={[["时间",time(row.at,true)],["级别",row.severity],["模块",row.module],["事件",row.event],
      ["接口",row.rpc],["HTTP 状态",row.httpStatus || "—"],["请求 ID",requestId],["Trace ID",traceId],["节点 ID",row.spanId]]}/>
    <div className="mon-tools">
      {can("traces") && (traceId || requestId) && <Button onClick={() => selection.related ? back("traces") :
        go("traces",{traceId,requestId})}>查看调用链</Button>}
      {can("incidents") && requestId && <Button variant="secondary" onClick={() => go("incidents",{requestId})}>关联故障</Button>}
    </div>
  </OperationDrawer>;
}
function Search({page}: {page:Page}) {
  const {selection, go, back} = useMonitor();
  const {rpc,requestId,traceId,severity,module,event,status,minDurationMs,offset=0,related} = selection;
  const logs = page === "logs";
  const query = useRead(logs ? "ListLogs" : "ListTraces",{rpc,requestId,traceId,offset,limit:10,
    ...(logs ? {severity,module,event} : {status,minDurationMs})});
  const [filters,setFilters] = useState(false);
  const [open,setOpen] = useState<MonitorLog>();
  return <Panel title={logs ? related ? "关联日志" : "结构化日志" : "调用链样本"} actions={<div className="mon-tools">
    {related && <>
      <button onClick={() => back("traces")}><ArrowLeft size={16}/>返回调用链</button>
      <button onClick={() => go("logs")}>独立检索</button>
    </>}
    <Button className="mon-mobile" variant="secondary" onClick={() => setFilters(true)}><ListFilter size={16}/>筛选</Button>
  </div>}>
    {related && <p className="mon-note">Trace ID · {traceId}</p>}
    <Filters key={JSON.stringify([rpc,requestId,traceId,severity,module,event,status,minDurationMs])} page={page} />
    {filters && <OperationDrawer title="筛选条件" onClose={() => setFilters(false)}>
      <Filters page={page} close={() => setFilters(false)} />
    </OperationDrawer>}
    <Result query={query} paged empty={logs ? "当前窗口未找到匹配的结构化日志" : "未找到匹配样本，调用链可能未采样或已过期"}>{r => <>
      {logs ? <Grid label="日志列表" headings={["时间","级别","模块","事件","接口","HTTP","详情"]}
        rows={r.logs.map(row => [time(row.at,true),row.severity,row.module,row.event,row.rpc || "—",httpStatus(row.httpStatus),
          <button onClick={() => setOpen(row)}>查看详情</button>])} /> :
        <Grid label="调用链列表" headings={["开始时间","接口","HTTP","耗时","请求 ID","Trace ID","详情"]}
          rows={r.spans.map(row => [time(row.at,true),row.rpc || row.operation || row.name,httpStatus(row.httpStatus),
            number(row.durationMs," ms"),row.requestId || "—",
            row.traceId ? <code title={row.traceId}>{row.traceId.slice(0,6)}…{row.traceId.slice(-8)}</code> : "—",
            row.traceId && row.spanId ?
              <button onClick={() => go("traces",selectTrace(row))}>查看详情</button> : "—"])} />}
      {open && r.logs.includes(open) && <LogDetail row={open} close={() => setOpen(undefined)}/>}
    </>}</Result>
  </Panel>;
}
export function Explorer({ page }: {page:Page}) {
  const { selection } = useMonitor();
  return page === "traces" && selection.rootSpanId ? <TraceDetail/> : <Search page={page}/>;
}

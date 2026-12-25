import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { ApiError } from "../../api/errors";
import { alertRequest } from "../../api/monitor";
import { useSessionQueryKey } from "../../auth/queryKeys";
import { hasPermission, useSession } from "../../auth/session";
import { Button } from "../../components/Button";
import { ListState } from "../../components/ListState";
import type { AlertRule, AlertQuery, AlertResult } from "../../generated";
import { OperationDrawer } from "../integrations/OperationDrawer";
import { audiences, Fields, Grid, number, Pager, time, useMonitor } from "./shared";

const kinds: Record<string,string> = { http:"HTTP", postgres:"PostgreSQL", redis:"Redis" };
const metrics: Record<string,string[]> = {
  http: ["p95_ms","p99_ms","error_rate_pct"], postgres: ["p95_ms","failure_rate_pct","avg_ms"],
  redis: ["p95_ms","failure_rate_pct","avg_ms","memory_mb"],
};
const measures: Record<string,string> = {
  p95_ms:"P95 耗时",p99_ms:"P99 耗时",avg_ms:"平均探测",error_rate_pct:"5xx 错误率",
  failure_rate_pct:"探测失败率",memory_mb:"内存使用",
};
const ops: Record<string,string> = { gt:">",gte:"≥",lt:"<",lte:"≤" };
const states: Record<string,string> = {
  created:"已创建",edited:"已修订",enabled:"已启用",disabled:"已停用",unknown:"暂无数据",
  insufficient:"样本不足",normal:"正常",firing:"告警中",triggered:"已触发",recovered:"已恢复",exceeded:"单窗越限",
};
const deliveries: Record<string, string> = {
  disabled:"未开启投递", pending:"等待投递", retrying:"重试中", delivered:"已确认投递",
};
const names = ["告警规则","告警历史","通知渠道","投递记录"];
const unit = (metric: string) => metric.endsWith("_pct") ? "%" : metric === "memory_mb" ? " MiB" : " ms";
const source = (r: AlertRule) => r.kind === "http" ?
  (audiences[r.audience] ?? r.audience) + (r.rpc ? " · " + r.rpc : "") : kinds[r.kind];
const threshold = (r: AlertRule) => measures[r.metric] + " " + ops[r.comparator] + " " + number(r.threshold,unit(r.metric));
const describe = (r: AlertRule) => [r.name, source(r), threshold(r), r.windowMinutes + " 分钟", "最少 " + r.minSamples + " 个样本",
  "连续 " + r.triggerWindows + " 个窗口触发，连续 " + r.recoveryWindows + " 个窗口恢复"].join(" · ");
const options = (choices: Record<string,string>) => Object.entries(choices).map(([key,value]) => <option key={key} value={key}>{value}</option>);

type Editor = { rule?: AlertRule; toggle?: boolean };
function RuleEditor({ initial, sources, done }: {
  initial: Editor; sources: string[]; done: (changed: boolean) => void;
}) {
  const { can, deny } = useMonitor();
  const r = initial.rule;
  const [kind,setKind] = useState(r?.kind ?? sources[0]);
  const [metric,setMetric] = useState(r?.metric ?? metrics[kind][0]);
  const [pending,setPending] = useState<{ query:Partial<AlertQuery>; result:AlertResult }>();
  const [busy,setBusy] = useState(false);
  const [error,setError] = useState("");
  const [uncertain,setUncertain] = useState(false);
  const controller = useRef<AbortController | null>(null);
  useEffect(() => () => controller.current?.abort(), []);
  const toggle = initial.toggle;
  const title = toggle ? (r?.enabled ? "停用规则" : "启用规则") : r ? "编辑规则" : "新建规则";
  async function requestPreview(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (busy || pending || uncertain) return;
    const data = new FormData(e.currentTarget);
    const text = (key:string) => String(data.get(key) ?? "").trim();
    const rule: AlertRule = {
      id:r?.id ?? "", revision:r?.revision ?? 0, state:"", evaluatedAt:"", enabled:false, lastValue:undefined,
      name:text("name"),kind,metric,comparator:text("comparator"),threshold:Number(text("threshold")),
      rpc:text("rpc"),audience:text("audience"),windowMinutes:Number(text("windowMinutes")),
      minSamples:Number(text("minSamples")),triggerWindows:Number(text("triggerWindows")),recoveryWindows:Number(text("recoveryWindows")),
    };
    if (!toggle && (!rule.name || (kind === "http" && rule.audience === "all" && !can("overview") && !rule.rpc))) {
      setError("请填写有效名称。全服务汇总需要总览权限，或指定单个接口。"); return;
    }
    const query = toggle && r ? {id:r.id,enabled:!r.enabled,expectedRevision:r.revision} : {rule,expectedRevision:rule.revision};
    setBusy(true); setError("");
    const c = new AbortController(); controller.current=c;
    try {
      const result = await alertRequest("PreviewAlertRule",query,{manual:true,signal:c.signal},toggle ? r : rule);
      if (!c.signal.aborted) setPending({ query,result });
    } catch (failure) {
      if (!c.signal.aborted && failure instanceof ApiError && failure.httpStatus === 403) { deny(); return; }
      setError(failure instanceof ApiError ? failure.userMessage() : "试算失败，请核对规则。");
    } finally { setBusy(false); }
  }
  async function commit() {
    if (!pending || busy || uncertain) return;
    const c = new AbortController(); controller.current=c;
    setBusy(true); setError("");
    try {
      await alertRequest(toggle ? "SetAlertRuleEnabled" : "SaveAlertRule", {
        ...pending.query, confirmationId:pending.result.confirmationId,
      }, {manual:true,signal:c.signal},pending.result.rule);
      if (!c.signal.aborted) done(true);
    } catch (failure) {
      if (!c.signal.aborted && failure instanceof ApiError && failure.httpStatus === 403) { deny(); return; }
      setPending(undefined); setUncertain(true);
      setError(failure instanceof ApiError && failure.isRevisionConflict() ? "规则已变更，请重新读取后操作。" :
        "未能确认操作结果，请关闭并核对最新状态，不要重复提交。");
    } finally { setBusy(false); }
  }
  return <OperationDrawer title={title} busy={busy} onClose={() => done(uncertain)}>
    <form className="mon-form" onSubmit={requestPreview}>
      {r && <p>当前版本 {r.revision} · {describe(r)} · {r.enabled ? "已启用" : "已停用"}</p>}
      {!toggle && <fieldset className="mon-form" disabled={busy || !!pending || uncertain}>
        <label>规则名称<input name="name" required maxLength={64} defaultValue={r?.name} /></label>
        <label>数据源<select value={kind} onChange={e => {setKind(e.target.value);setMetric(metrics[e.target.value][0]);}}>
          {sources.map(k => <option key={k} value={k}>{kinds[k]}</option>)}</select></label>
        {kind === "http" && <>
          <label>调用范围<select name="audience" defaultValue={r?.audience || "all"}>
            {options(can("endpoints") ? audiences : {all:audiences.all})}</select></label>
          {can("endpoints") && <label>接口 RPC（可选）<input name="rpc" defaultValue={r?.rpc} maxLength={128} /></label>}
        </>}
        <label>指标<select value={metric} onChange={e => setMetric(e.target.value)}>
          {metrics[kind].map(k => <option key={k} value={k}>{measures[k]}</option>)}</select></label>
        <label>比较符<select name="comparator" defaultValue={r?.comparator ?? "gt"}>{options(ops)}</select></label>
        <label>阈值（{unit(metric).trim()}）<input type="number" required name="threshold" min="0" step="any"
          max={metric.endsWith("_pct") ? 100 : 1e12} defaultValue={r?.threshold} /></label>
        <label>观察窗口<select name="windowMinutes" defaultValue={r?.windowMinutes ?? 5}>
          {[5,15,60].map(n => <option key={n} value={n}>{n} 分钟</option>)}</select></label>
        <label>最小样本数<input type="number" name="minSamples" required min={1} max={1000000} defaultValue={r?.minSamples ?? 1} /></label>
        <label>连续触发窗口数<input type="number" name="triggerWindows" required min={1} max={60} defaultValue={r?.triggerWindows ?? 3} /></label>
        <label>连续恢复窗口数<input type="number" name="recoveryWindows" required min={1} max={60} defaultValue={r?.recoveryWindows ?? 2} /></label>
      </fieldset>}
      <small>{toggle ? "停用会暂停评估，不会记为自然恢复。" : "保存后规则为停用状态，需单独启用。"}试算不写入规则，也不发消息。</small>
      {pending?.result.rule && <section aria-label="试算与变更复核">
        <h3>试算与变更复核</h3><p>{title} · {describe(pending.result.rule)}</p>
        <p>试算结果　{states[pending.result.state] ?? "暂无数据"}　{number(pending.result.value,unit(metric))}</p>
      </section>}
      {error && <p role="alert">{error}</p>}
      {pending ? <div className="mon-tools">
        <Button disabled={busy} variant="secondary" onClick={() => setPending(undefined)}>重新核对</Button>
        <Button loading={busy} onClick={() => void commit()}>确认{toggle ? title : "保存"}</Button>
      </div> : <Button type="submit" loading={busy} disabled={uncertain}>试算并复核</Button>}
    </form>
  </OperationDrawer>;
}

export function Alerts() {
  const { session } = useSession();
  const client = useQueryClient();
  const { can, refresh, manual, deny } = useMonitor();
  const [tab,setTab] = useState(0);
  const [offset,setOffset] = useState(0);
  const [reload,setReload] = useState(0);
  const [editor,setEditor] = useState<Editor>();
  const sources = Object.keys(kinds).filter(k => k === "http" ? can("overview") || can("endpoints") : can(k === "redis" ? "redis" : "postgres"));
  const manage = hasPermission(session,"observability:alerts:manage") && sources.length > 0;
  const prefix = useSessionQueryKey(["monitor","rules"]);
  const auditKey = useSessionQueryKey(["audit-events"]);
  const query = useQuery({
    queryKey:[...prefix,tab,offset,refresh,reload],retry:false,gcTime:0,refetchOnWindowFocus:false,refetchOnReconnect:false,
    queryFn:({signal}) => alertRequest(tab === 0 || tab === 2 ? "ListAlertRules" : "ListAlertEvents",
      {offset,limit:10},{signal,manual:manual || reload > 0}).catch(error => {
        if (!signal.aborted && error instanceof ApiError && error.httpStatus === 403) deny();
        throw error;
      }),
  });
  function done(changed: boolean) {
    setEditor(undefined);
    void client.invalidateQueries({ queryKey:auditKey });
    if (changed) void client.invalidateQueries({queryKey:prefix});
  }
  return <section className="mon-panel">
    <div className="mon-head"><div className="mon-tabs">{names.map((label,i) => <button key={label} aria-pressed={tab === i}
      onClick={() => {setTab(i);setOffset(0);}}>{label}</button>)}</div>
      <Button variant="secondary" loading={query.isFetching} onClick={() => setReload(n => n + 1)}>刷新</Button>
    </div>
    <ListState loading={query.isLoading} error={query.error} onRetry={() => setReload(n => n + 1)}>
      {query.data && <>
        {!query.data.evaluationEnabled &&
          <p className="mon-notice">服务端规则评估未开启，启用规则不会启动评估。</p>}
        {tab === 0 && <>
          <div className="mon-head"><h2>告警规则</h2>{manage && <Button onClick={() => setEditor({})}>新建规则</Button>}</div>
          <Grid label="告警规则" headings={["名称","范围","触发条件","窗口","状态","最近评估","操作"]}
            rows={query.data.rules.map(r => [r.name,source(r),threshold(r),r.windowMinutes+" 分钟",r.enabled ? states[r.state] ?? "已启用" : "已停用",
              time(r.evaluatedAt,true), manage ? <div className="mon-tools">
                <button onClick={() => setEditor({rule:r})}>编辑与试算</button>
                <button onClick={() => setEditor({rule:r,toggle:true})}>{r.enabled ? "停用" : "启用"}</button>
              </div> : "只读"])} />
        </>}
        {tab === 2 ? <>
          <h2>阈值告警 · 企业微信</h2>
          <Fields data={[["投递开关", query.data.deliveryEnabled === true ? "已允许排队" : "未开启投递"],
            ["规则评估",query.data.evaluationEnabled ? "已开启" : "未开启"],
            ["接收方","由本机 DSH 配置"],["通知协议","DSH v3"]]} />
          <p className="mon-note">投递开关由服务端控制。允许排队仅说明新通知可进入队列，无法据此确认 DSH 在线。请在投递记录中查看每条消息的回执。</p>
        </>
          : tab !== 0 && <Grid label={names[tab]} headings={["时间","规则","状态","观测值",tab===1?"说明":"投递结果"]}
            rows={query.data.events.map(e => [time(e.at,true),e.name,states[e.state] ?? e.state,number(e.value),
              tab===1 ? e.detail || "—" : deliveries[e.delivery] ?? "无回执"])} />}
        {tab !== 2 && <Pager offset={offset} next={query.data.nextOffset} change={setOffset} />}
      </>}
    </ListState>
    {editor && !query.error && <RuleEditor initial={editor} sources={sources} done={done} />}
  </section>;
}

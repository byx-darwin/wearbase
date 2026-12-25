import { useEffect, useRef, useState } from "react";
import type { MonitorPoint } from "../../generated";
import { Empty, Grid, number, Panel, time, useMonitor } from "./shared";

export const colors = ["#108467", "#4579cf", "#d88627", "#ce493e"];
export type PlotPoint = MonitorPoint & { redisAverage?: number };
export type Line = [string, (point: PlotPoint) => number | undefined, number];
const finite = (n?: number): n is number => n != null && Number.isFinite(n);

export function Chart({ title, series, lines, suffix = "" }: {
  title: string; series: PlotPoint[]; lines: Line[]; suffix?: string;
}) {
  const { range, zoom } = useMonitor();
  const [width, setWidth] = useState(530);
  const [hover, setHover] = useState<number>();
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!ref.current || typeof ResizeObserver !== "function") return;
    const observer = new ResizeObserver(entries => setWidth(Math.max(200, entries[0].contentRect.width)));
    observer.observe(ref.current);
    return () => observer.disconnect();
  }, []);
  const start = Date.parse(range.from), end = Date.parse(range.to);
  const rows = series.map(point => ({ at: Date.parse(point.at), values: lines.map(([, value]) => value(point)) }))
    .filter(row => Number.isFinite(row.at)).sort((a, b) => a.at - b.at);
  const values = rows.flatMap(row => row.values.filter(finite));
  const lo = Math.min(start, rows[0]?.at ?? start);
  const hi = Math.max(end, rows[rows.length - 1]?.at ?? end);
  const peak = Math.max(0, ...values), mag = 10 ** Math.floor(Math.log10(peak || 1));
  const max = peak ? Math.ceil(peak / mag * 2) * mag / 2 : 1;
  const floor = suffix === "%" && Math.min(...values) > 80 ? Math.floor(Math.min(...values)) - 1 : 0;
  const ticks = width < 370 ? 3 : 5;
  const x = (at: number) => 49 + (width - 69) * (at - lo) / (hi - lo);
  const y = (n: number) => 136 - 125 * (n - floor) / (max - floor);
  // Traceway returns minute buckets. Sparse samples must not imply continuity.
  const step = 60_000;
  const active = hover == null ? undefined : rows[hover];
  const closest = (clientX: number) => {
    const px = clientX - (ref.current?.getBoundingClientRect().left ?? 0);
    return rows.reduce((best, row, i) => Math.abs(x(row.at) - px) < Math.abs(x(rows[best].at) - px) ? i : best, 0);
  };
  return <Panel title={title} actions={<div className="mon-legend">{lines.map(([name,, index]) =>
    <span key={name}><i style={{ background: colors[index] }} />{name}</span>)}</div>}>
    <div ref={ref} className="mon-chart">
      {!values.length ? <Empty text="当前窗口无可用趋势数据" /> :
        <svg viewBox={`0 0 ${width} 164`} tabIndex={0} role="button" aria-label={title + "，方向键查看时间点，回车缩小范围"}
          onPointerMove={e => setHover(closest(e.clientX))} onPointerLeave={() => setHover(undefined)}
          onClick={e => zoom(rows[closest(e.clientX)].at)} onBlur={() => setHover(undefined)}
          onKeyDown={e => {
            if (e.key === "Escape") setHover(undefined);
            if (e.key === "Enter" || e.key === " ") { e.preventDefault(); zoom((active ?? rows[0]).at); }
            if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
              e.preventDefault();
              setHover(n => Math.min(rows.length - 1, Math.max(0, (n ?? -1) + (e.key === "ArrowLeft" ? -1 : 1))));
            }
          }}>
          {[0,1,2,3,4].map(i => {
            const v = floor + (max - floor) * i / 4;
            return <g key={i}><path d={`M49 ${y(v)}H${width-20}`} stroke="#dce6e1" strokeDasharray="3 4" />
              <text x="43" y={y(v)+4} textAnchor="end">{number(v, suffix === "%" ? "%" : "")}</text></g>;
          })}
          {Array.from({ length: ticks + 1 }, (_, i) => {
            const d = lo + (hi-lo) * i / ticks;
            return <text key={i} x={x(d)} y="158" textAnchor="middle">{new Date(d).toTimeString().slice(0,5)}</text>;
          })}
          {lines.map(([name,, index], j) => {
            const c = colors[index];
            let path = "", previous: number | undefined;
            const points: [number, number][] = [];
            for (const row of rows) {
              const v = row.values[j];
              if (!finite(v)) { previous = undefined; continue; }
              path += (previous == null || row.at - previous > step ? "M" : "L") + x(row.at) + " " + y(v);
              previous = row.at;
              points.push([row.at, v]);
            }
            const high = Math.max(...points.map(([,v]) => v));
            return <g key={name}>
              {lines.length === 1 && points.length > 1 && !path.slice(1).includes("M") &&
                <path fill={c} opacity=".08" d={path + `V136 H${x(points[0][0])} Z`} />}
              <path fill="none" stroke={c} strokeWidth="2" strokeLinejoin="round" d={path} />
              {points.map(([at, v], i) => <circle key={i} cx={x(at)} cy={y(v)} r={v === high || at === active?.at ? 3.1 : 1.6} fill={c} />)}
            </g>;
          })}
          {active && <line x1={x(active.at)} x2={x(active.at)} y1="10" y2="136" stroke="#527469" strokeDasharray="4 3" />}
        </svg>}
      {active && <div role="status" className="mon-tooltip" style={x(active.at) > width/2 ? {right:width-x(active.at)+8} : {left:x(active.at)+8}}>
        {time(new Date(active.at).toISOString()).slice(0,8)}
        {lines.map(([name], i) => <div key={name}>{name}　{number(active.values[i],suffix)}</div>)}
      </div>}
    </div>
    {values.length > 0 && <details>
      <summary>查看{title}数据</summary>
      <Grid label={title} headings={["时间", ...lines.map(([name]) => name)]}
        rows={rows.map(row => [time(new Date(row.at).toISOString(), true), ...row.values.map(v => number(v,suffix))])} />
    </details>}
  </Panel>;
}

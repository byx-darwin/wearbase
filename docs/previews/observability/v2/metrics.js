const teal='#0b886c',blue='#4579cf',orange='#d88627',red='#ce493e'
function chart(name,rows,lines,unit='',fill=true){
  const id=graphs.push({rows,lines,unit,fill})-1
  return `<section class="panel graph">${heading(name,legend(lines.map(l=>l[0]),lines.map(l=>l[2])))}
    <div class="chart" tabindex="0" role="button" aria-label="${name}，方向键选点，回车缩小范围" data-id="${id}"></div></section>`
}
function draw(el){
  const {rows,lines,unit,fill}=graphs[el.dataset.id]
  const w=el.clientWidth,h=el.clientHeight,left=unit==='%'?43:34,right=w-19,top=10,bottom=h-24
  const N=rows.length
  const peak=Math.max(...lines.flatMap(([,k])=>rows.map(r=>r[k])))
  const mag=10**Math.floor(Math.log10(peak||1))
  const max=peak?Math.ceil(peak/mag*2)*mag/2:1
  const floor=peak>90&&unit==='%'?Math.floor(Math.min(...rows.map(r=>r[lines[0][1]])))-1:0
  const x=j=>left+(right-left)*(N===1?.5:j/(N-1)),y=v=>bottom-(bottom-top)*(v-floor)/(max-floor)
  const number=v=>Number(v.toFixed(v<1?3:2))
  let svg=`<svg viewBox="0 0 ${w} ${h}" aria-hidden="true">`
  for(let j=0;j<=4;j++){
    const v=floor+(max-floor)*j/4
    svg+=`<path d="M${left} ${y(v)} H${right}" fill="none" stroke="#dce6e1" stroke-dasharray="${j?'3 4':'0'}"/><text x="${left-7}" y="${y(v)+4}" text-anchor="end">${number(v)}${unit==='%'?'%':''}</text>`
  }
  const ticks=Math.min(w<370?3:5,N-1)
  for(let j=0;j<=ticks;j++){
    const k=ticks?Math.round(j*(N-1)/ticks):0
    svg+=`<text x="${x(k)}" y="${h-4}" text-anchor="middle">${stamp(end-N+k)}</text>`
  }
  lines.forEach(([,k,c],i)=>{
    const path=rows.map((r,j)=>(j?'L':'M')+x(j)+' '+y(r[k])).join(' ')
    if(!i&&fill)svg+=`<path d="${path} V${bottom} H${left} Z" fill="${c}" opacity=".08"/>`
    const high=rows.findIndex(r=>r[k]===Math.max(...rows.map(r=>r[k])))
    svg+=`<path d="${path}" stroke="${c}" fill="none" stroke-linejoin="round" stroke-linecap="round" stroke-width="2.1"/><circle r="3.4" cx="${x(high)}" cy="${y(rows[high][k])}" fill="${c}" stroke="white"/>`
  })
  el.innerHTML=svg+'<g></g></svg><div class="tip" role="status" hidden></div>'
  const tip=el.querySelector('.tip'),cursor=el.querySelector('g')
  let pos=Math.floor(N/2)
  function show(j){
    pos=Math.min(N-1,Math.max(0,j))
    cursor.innerHTML=`<path d="M${x(pos)} ${top}V${bottom}" stroke="#719082" stroke-dasharray="4 3"/>`+lines.map(([,k,c])=>`<circle cx="${x(pos)}" cy="${y(rows[pos][k])}" r="4" fill="${c}" stroke="white"/>`).join('')
    tip.hidden=false
    tip.textContent=stamp(end-N+pos)+' – '+stamp(end-N+pos+1)+'\n'+lines.map(([n,k])=>n+'   '+number(rows[pos][k])+unit).join('\n')
    tip.style.left=Math.max(0,Math.min(w-tip.offsetWidth,x(pos)>w/2?x(pos)-tip.offsetWidth-10:x(pos)+10))+'px'
  }
  const hide=()=>{tip.hidden=true;cursor.innerHTML=''}
  const zoom=()=>{const stop=Math.min(end,Math.max(end-N+Math.min(5,N),end-N+pos+3));setRange(stop-Math.min(5,N),stop)}
  el.onpointermove=e=>show(Math.round((e.clientX-el.getBoundingClientRect().left-left)/(right-left)*(N-1)))
  el.onpointerleave=el.onblur=hide
  el.onclick=e=>{el.onpointermove(e);zoom()}
  el.onkeydown=e=>{if(e.key==='Enter')zoom();else if(e.key==='ArrowRight'||e.key==='ArrowLeft')show(pos+(e.key==='ArrowRight'?1:-1));else if(e.key==='Escape')hide()}
}
function stats({total:t,series:s}){
  return metrics([['请求量',full(t.count),'','4xx 请求　'+full(t.client),'Activity'],
    ['QPS',t.qps.toFixed(2),'','分钟峰值　'+Math.max(...s.map(r=>r.qps)).toFixed(2),'Gauge'],
    ['P95 耗时',t.p95??'—',t.count?'ms':'','P50　'+(t.count?t.p50+' ms':'—'),'Timer'],
    ['P99 耗时',t.p99??'—',t.count?'ms':'','平均　'+(t.count?t.avg.toFixed(1)+' ms':'—'),'Clock3'],
    ['5xx 错误率',t.count?t.rate.toFixed(2):'—',t.count?'%':'','5xx 请求　'+t.bad,'TriangleAlert']])
}
const latencyLines=[['P50','p50',teal],['P95','p95',blue],['P99','p99',orange]]
function httpCharts(s){
  return chart('请求速率 · 次/秒',s,[['QPS','qps',teal]])+chart('接口耗时 · ms',s,latencyLines,' ms',false)
}
function dependencies(){
  const dep=(i,note,color='')=>`<a class="dep" href="#${pages[i]}"><span class="symbol ${color}">${I(glyphs[i])}</span><div><b>${labels[i]}</b><small>${note}</small></div>${noInfo()&&i===5?badge('仅探测','warn'):badge('正常')}</a>`
  return `<section class="panel">${heading('依赖与采集状态','<small>全站</small>')}
    ${dep(4,'平均探测 '+dbTotal.pg.toFixed(2)+' ms')+
      dep(5,'平均探测 '+dbTotal.redis.toFixed(2)+' ms','redis')}
    <div class="dep"><span class="symbol tele">${I('Radio')}</span><div><b>Traceway</b><small>最后采集 ${stamp(clock)}:00</small></div>${badge('采集中')}</div></section>`
}
function overview(){
  let body=stats(series)
  if(!series.total.count)body+=empty('当前窗口无请求','未计算耗时和错误率')
  else body+=`<div class="duo">${httpCharts(series.series)}
    ${chart('错误率',series.series,[['4xx','rate4',orange],['5xx','rate',red]],'%',false)}
    ${allow(4)?chart('依赖探测 · ms',probes,[['PostgreSQL','pg',blue],['Redis','redis',teal]],' ms',false):''}</div>`
  if(!allow(1))return body
  return body+`<div class="split"><section class="panel">${heading(scenario===7?'接口样本 · 结果已截断':'慢接口排行',link(1))}
    ${rankRows(true)}</section>${dependencies()}</div>`+incidents(true)
}
const codes=['全部状态','2xx','4xx','5xx']
function codeMatch(status){return !view.code||Math.floor(status/100)===Number(codes[view.code][0])}
function rankRows(short=false){
  const rank=series.rank.filter(r=>short||(find(r.api.name,r.api.client)&&(!view.errors||(view.errors===1?r.client:r.bad))))
  displayRows=rank
  const rows=rank.map(({api,count,p95,p99,qps,rate})=>[api.name,...(short?[]:[api.client]),full(count)+(count<100?' · 小样本':''),...(short?[]:[qps.toFixed(2)]),
    `<span class="bar"><i style="width:${100*p95/series.rank[0].p95}%"></i></span>${p95} ms`,...(short?[]:[p99+' ms']),pct(rate),I('ChevronRight')])
  const headers=['接口',...(short?[]:['调用端']),'>请求量',...(short?[]:['>QPS']),'>P95',...(short?[]:['>P99']),'>5xx 错误率','']
  if(!rows.length)return empty('未找到匹配接口')
  return short?table(headers,rows.slice(0,5),'openApi'):paged(headers,rows,'openApi',10)
}
function openApi(j){go(1,{api:displayRows[j+(page===1?(view.offset||0)*10:0)].api.id})}
function endpoints(){
  if(view.api!=null){
    const api=catalog[view.api],a=aggregate(buckets,0,api.id)
    return `<section class="panel">${heading(api.name,button('接口列表','backTo(1)')+`<button data-view-traces class="btn" onclick="go(2,{apiFilter:${api.id+1}})">查看调用链</button>`)}
      ${fields([['调用端',api.client],['成功',full(a.total.count-a.total.bad-a.total.client)],['4xx',a.total.client],['5xx',a.total.bad]])}</section>`+
      (!a.total.count?empty('无可用请求'):stats(a)+`<div class="duo">${httpCharts(a.series)}${chart('错误率',a.series,[['4xx','rate4',orange],['5xx','rate',red]],'%',false)}${chart('请求量 · 每分钟',a.series,[['总请求','count',blue]])}</div>`)
  }
  return `<section class="panel">${heading(scenario===7?'接口样本 · 结果已截断':'接口排行','<small>按 P95 降序 · 点击接口查看分析</small>')}
    ${filters([['状态筛选',['全部接口','出现 4xx','出现 5xx'],'errors']],'搜索接口或调用端')}<div id="results">${rankRows()}</div></section>`
}
function dependency(pg){
  const k=pg?'pg':'redis',d=dbTotal,restricted=!pg&&noInfo()
  const m=(v,unit='')=>restricted?'—':v+unit
  const values=[['平均探测',d[k].toFixed(2),'ms',buckets.length*6+' 次探测','Timer'],['失败率','0','%','探测全部成功','Activity'],
    ['平均连接',m(d[k+'Conn'].toFixed(1)),'',pg?'当前数据库':'共享实例','Network'],
    ['缓存命中率',m(d[k+'Hit'].toFixed(2),'%'),'',pg?'回滚 '+d.rollback.toFixed(2)+'/s':'淘汰 '+m(d.evict,'/s'),'Gauge'],
    [pg?'事务提交':'命令速率',m((pg?d.commit:d.commands).toFixed(1),'/s'),'',pg?'死锁 '+d.deadlocks+'/s':'内存 '+m(d.mem.toFixed(1),' MB'),'ChartNoAxesCombined']]
  const trend=(name,lines,u='')=>chart(name,probes,lines,u,false)
  const charts=trend('探测延迟 · ms',[['平均',k,teal],['P95',k+'95',blue],['P99',k+'99',orange]],' ms')+
    (restricted?'':trend('连接数',[['平均连接',k+'Conn',blue]])+trend('缓存命中率',[['命中率',k+'Hit',teal]],'%')+
    (pg?trend('事务提交 · 次/秒',[['提交','commit',blue]])+trend('事务回滚 · 次/秒',[['回滚','rollback',orange]])+
    trend('死锁 · 次/秒',[['死锁','deadlocks',red]]):trend('内存使用 · MB',[['内存','mem',blue]],' MB')+trend('命令速率 · 次/秒',[['命令','commands',teal]])+trend('淘汰速率 · 次/秒',[['淘汰','evict',orange]])))
  displayRows=samples.flatMap(t=>nodes(t).filter(n=>n.type===(pg?1:2)).map(n=>({t,n}))).sort((a,b)=>b.n.duration-a.n.duration)
  return (restricted?'<div class="warning">Redis INFO 无权限，仅显示 PING 探测和独立的已采样命令。</div>':'')+metrics(values)+`<div class="duo">${charts}</div>
  <section class="panel">${heading('慢操作样本', '<small>已采样 · 按单次操作耗时降序</small>')}
  ${unsampled()?empty('未采样，无法查看慢操作'):paged(['操作','开始时间','耗时','关联接口',''],displayRows.map(({t,n})=>[n.name,at(n.start),n.duration+' ms',t.api.name,I('ChevronRight')]),'openSlow',5)}</section>`
}
function openSlow(j){const {t,n}=displayRows[j+(view.offset||0)*5];go(2,{trace:t.id,node:n.idx})}

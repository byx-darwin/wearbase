const apiOptions=['全部接口',...catalog.map(a=>a.name)]
const statusLabel=t=>badge('HTTP '+t.status,t.status>=500?'fail':t.status>=400?'warn':'ok')
const idLabel=id=>`<code title="${id}">${id.slice(0,6)}…${id.slice(-8)}</code>`
const byId=id=>samples.find(t=>t.id===id)
function traceRows(){
  displayRows=samples.filter(t=>(!view.apiFilter||view.apiFilter===t.api.id+1)&&codeMatch(t.status)&&t.duration>=Number(view.min||0)&&find(t.api.name,t.req,t.trace))
  return paged(['开始时间','接口','耗时','状态','请求 ID','Trace ID',''],displayRows.map(t=>[at(t.start),t.api.name,t.duration+' ms',statusLabel(t),'<code>'+t.req+'</code>',idLabel(t.trace),I('ChevronRight')]),'openTrace')
}
function openTrace(j){
  const t=displayRows[(view.offset||0)*9+j]
  go(2,{trace:t.id,node:3})
}
function traces(){
  if(view.trace)return waterfall()
  return `<section class="panel trace-list">${heading('请求链路','<small>已采样 · 按开始时间倒序</small>')}
  ${filters([['接口',apiOptions,'apiFilter'],['HTTP 状态',codes,'code']],'接口、Trace ID 或请求 ID')}
  <div id="results">${traceRows()}</div></section>`
}
const components=['WearBase','PostgreSQL','Redis','外部调用']
function detail(n,t){
  return heading('节点详情　'+n.name,n.failed?badge('失败','fail'):badge('成功'))+
  fields([['节点类型',n.type?'CLIENT':'SERVER'],['开始偏移',n.offset+' ms'],['持续时间',n.duration+' ms'],['占总耗时',(n.duration/t.duration*100).toFixed(1)+'%'],['组件',components[n.type]],['Span ID','<code>'+n.id+'</code>']])
}
function toggleTree(el){
  const folded=el.parentElement.classList.toggle('folded')
  el.textContent=folded?'展开子节点':'收起子节点'
  el.setAttribute('aria-expanded',String(!folded))
}
function selectNode(idx){
  const t=byId(view.trace)
  view.node=idx
  const n=nodes(t)[idx]
  document.querySelectorAll('.pick').forEach((el,j)=>{
    el.classList.toggle('selected',idx===j);el.setAttribute('aria-pressed',String(idx===j))
  })
  $('#node').innerHTML=detail(n,t)
  if(innerWidth<=740)modal('调用节点',detail(n,t))
}
function waterfall(){
  const t=byId(view.trace)
  if(!t)return empty('该请求已移出所选时间范围','请调整时间范围查看原始请求')+button('返回链路列表','go(2)')
  const spans=nodes(t),selected=view.node??3,total=t.duration,max=Math.ceil(total/50)*50
  const keys=[...new Set(spans.map(n=>n.type))]
  return `<section class="panel">${heading(`<span class="line">${t.api.name} ${statusLabel(t)}</span>`,
    `<div class="tools">${button('链路列表','backTo(2)')+button('查看关联日志',`go(3,{related:${t.id},tab:1})`,'btn')}</div>`)}
    ${fields([['Trace ID','<code>'+t.trace+'</code>'],['开始时间',at(t.start)],['总耗时','<b>'+total+' ms</b>'],['节点数',spans.length],['请求 ID','<code>'+t.req+'</code>']])}</section>
    <section class="panel">${heading('调用瀑布图',legend(keys.map(k=>components[k]),keys.map(k=>colors[k])))}
    <button class="mobileTree" onclick="toggleTree(this)" aria-expanded="true">收起子节点</button>
    <div class="spanrow axis"><span>调用节点</span><div class="scale">${Array.from({length:6},(_,i)=>`<span style="left:${i*20}%">${i*max/5}</span>`).join('')}</div><span class="num">耗时</span></div>
    ${spans.map(n=>`<button class="spanrow pick ${selected===n.idx?'selected':''}" onclick="selectNode(${n.idx})" aria-pressed="${selected===n.idx}"><span class="node" style="padding-left:${n.idx?25:0}px;color:${['#126550','#285caa','#965614','#af342d'][n.type]}">${I(['Server','Database','Layers','Cloud'][n.type])}${n.name}</span>
    <span class="track"><i style="left:${100*n.offset/max}%;width:${100*n.duration/max}%;background:${colors[n.type]}"></i></span><span class="num">${n.duration} ms</span></button>`).join('')}</section>
    <section class="panel" id="node">${detail(spans[selected],t)}</section>`
}
const levels=['全部级别','ERROR','WARN','INFO']
const modules=['全部模块','http','redis','postgres','identity']
const levelBadge=lv=>badge(lv,lv==='ERROR'?'fail':lv==='WARN'?'warn':'info')
function logRows(){
  if(view.tab&&!view.related)return empty('未选择请求','从调用链或日志详情打开关联日志')+button('选择链路','go(2)')
  const set=view.tab?samples.filter(t=>t.id===view.related):samples
  displayRows=set.flatMap(eventsFor).filter(e=>
    (!view.level||levels[view.level]===e.level)&&(!view.module||modules[view.module]===e.module)&&
    (!view.apiFilter||e.t.api.id+1===view.apiFilter)&&find(e.text,e.module,e.t.api.name,e.t.trace,e.t.req,e.level)
  ).sort((a,b)=>b.time-a.time)
  return paged(['发生时间','级别','模块','事件','接口','请求 ID',''],displayRows.map(e=>[at(e.time),levelBadge(e.level),e.module,e.text,e.t.api.name,'<code>'+e.t.req+'</code>',I('ChevronRight')]),'logDetail')
}
function logs(){
  const t=byId(view.related)
  return `<section class="panel">${tabs(['日志检索','关联日志'],view.tab||0,'logTab')}
    ${view.tab&&t?heading(`<code>Trace ID　${t.trace}</code>`,unsampled()?'':button('返回调用链',`go(2,{trace:${t.id}})`,'link')):''}
    ${filters([['级别',levels,'level'],['模块',modules,'module'],['接口',apiOptions,'apiFilter']],'事件、Trace ID 或请求 ID')}
    <div id="results">${logRows()}</div></section>`
}
function logTab(j){go(3,{related:view.related,tab:j})}
function logDetail(j){
  const e=displayRows[(view.offset||0)*9+j],t=e.t
  modal('日志详情',`<div class="stack">${heading(e.text,levelBadge(e.level))}
    ${fields([['时间',at(e.time)],['模块',e.module],['接口',t.api.name],['请求 ID',t.req],['Trace ID','<code>'+t.trace+'</code>']])}
    <div class="tools">${unsampled()?'<small>调用链未采样</small>':button('查看链路',`go(2,{trace:${t.id},node:${e.idx}})`)}
    ${button('关联日志',`go(3,{related:${t.id},tab:1})`)}</div></div>`)
}

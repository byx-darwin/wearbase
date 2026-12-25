const $ = s => document.querySelector(s)
const pages = ['overview','endpoints','traces','logs','postgres','redis','incidents','alerts']
const labels = ['监控总览','接口监控','调用链追踪','日志检索','PostgreSQL','Redis','故障事件','告警配置']
const glyphs = ['Gauge','ChartNoAxesCombined','Workflow','ScrollText','Database','Layers','TriangleAlert','Bell']
const I = key => icons[key]
const dot = color => `<i class="dot" style="background:${color}"></i>`
const colors = ['#108467','#4b7dd3','#df9038','#d25a47']
const legend = (items, palette=colors) => `<div class="legend">${items.map((v,j)=>`<span>${dot(palette[j])}${v}</span>`).join('')}</div>`
const link = (n,label='查看全部')=>action(n,label)
const heading = (title,actions='')=>`<div class="row"><h2>${title}</h2>${actions}</div>`
const fmt = n=>Math.round(n).toLocaleString('en-US')
function toast(message){
  clearTimeout(noticeTimer)
  $('#notice').textContent=message; $('#notice').hidden=false
  noticeTimer=setTimeout(()=>$('#notice').hidden=true,2400)
}
function toggleNav(){document.body.classList.toggle('fold');document.querySelectorAll('.chart').forEach(draw)}
function shell(){
  const group=(name,open=false,action='')=>`<div class="wb-nav-group__toggle" aria-expanded="${open}" ${action}>${name}${I(open?'ChevronDown':'ChevronRight')}</div>`
  $('aside').innerHTML=`<div class="wb-sidebar__brand"><span class="wb-sidebar__brand-icon">${I('LayoutGrid')}</span><span><b>WearBase</b><small>管理控制台</small></span></div>
  <nav><div class="wb-nav-group">${group('概览',true)}<span class="wb-nav-link" aria-disabled="true">${I('LayoutGrid')}工作台</span></div>
  ${['系统管理','安全运营'].map(v=>`<div class="wb-nav-group">${group(v)}</div>`).join('')}
  <div class="wb-nav-group">${group('系统监控',true,'role="button" tabindex="0" onclick="foldMenu(this)" onkeydown="if(event.key===&quot;Enter&quot;)this.click()"')}
  <div>${labels.map((name,j)=>`<a class="wb-nav-link" href="#${pages[j]}" ${j===page?'aria-current="page"':''} onclick="if(innerWidth<=960)document.body.classList.remove('fold')">${I(glyphs[j])}${name}</a>`).join('')}</div></div></nav>
  <div class="wb-sidebar__account"><span class="wb-avatar">管</span><span><b>管理员</b><small>本地预览</small></span></div>`
  $('header').innerHTML=`<div class="wb-topbar__crumb"><button class="wb-icon-button" onclick="toggleNav()" aria-label="切换导航">${I('PanelLeftClose')}</button><span class="wb-topbar__root">控制台</span><span class="crumbSep">${I('ChevronRight')}</span><span class="wb-topbar__root">系统监控</span><span class="crumbSep">${I('ChevronRight')}</span><b>${labels[page]}</b></div>
  <div class="wb-topbar__actions"><span class="source">${I('Database')}模拟数据</span><span class="wb-avatar">管</span></div>`
}
function foldMenu(el){
  el.nextElementSibling.hidden=!el.nextElementSibling.hidden
  el.setAttribute('aria-expanded',String(!el.nextElementSibling.hidden))
  el.querySelector('svg').outerHTML=I(el.nextElementSibling.hidden?'ChevronRight':'ChevronDown')
}
const metrics=arr=>`<section class="panel metrics">${arr.map(([name,val,unit,note,icon])=>`<div class="metric"><div class="label">${I(icon)}${name}</div><div class="value">${val}<span class="unit">${unit}</span></div><div class="note">${note}</div></div>`).join('')}</section>`
function table(headers,rows,action=''){
  return `<div class="scroll"><table><thead><tr>${headers.map(h=>`<th class="${h.startsWith('>')?'num':''}">${h.replace(/^>/,'')}</th>`).join('')}</tr></thead><tbody>${rows.map((row,j)=>`<tr ${action?`data-action tabindex="0" onclick="${action}(${j})" onkeydown="if(event.key==='Enter')this.click()"`:''}>${row.map((v,i)=>`<td data-label="${headers[i].replace(/^>/,'')}" class="${headers[i].startsWith('>')?'num':''}">${v}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`
}
function modal(title,body){
  const dialog=$('dialog')
  dialog.innerHTML=heading(title,`<button class="wb-icon-button" aria-label="关闭" onclick="this.closest('dialog').close()">${I('X')}</button>`)+body
  dialog.showModal()
}
let page=0,noticeTimer,clock=base,end=base,minutes=15,scope=0,scenario=0,auto=0,timer
let buckets=[],samples=[],series=[],probes=[],dbTotal,view={},displayRows=[],graphs=[]
const scenarios=['正常数据','无请求','Traceway 不可用','采集延迟','未采样','Redis INFO 受限','仅总览权限','数据截断','正在加载','未接入','仅审计权限']
const noRequests=()=>scenario===1
const noInfo=()=>scenario===5
const unsampled=()=>scenario===4
const allow=n=>scenario===6?n===0:scenario===10?n===6:true
const esc=v=>String(v).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;').replaceAll("'","&#39;")
const action=(n,label)=>`<button class="link" onclick="go(${n})">${label}${I('ChevronRight')}</button>`
const button=(label,cmd,cls='btn')=>`<button class="${cls}" onclick="${cmd}">${label}</button>`
const badge=(s,cls='ok')=>`<span class="${cls}">${s}</span>`
const empty=(s,msg='')=>`<div class="empty" role="status">${I('Search')}<strong>${s}</strong><small>${msg}</small></div>`
const fields=arr=>`<div class="traceinfo">${arr.map(([k,v])=>`<div><small>${k}</small><span>${v}</span></div>`).join('')}</div>`
const choose=(name,values,index,handler)=>`<select aria-label="${name}" onchange="${handler}">${values.map((s,j)=>`<option ${j===index?'selected':''}>${s}</option>`).join('')}</select>`
const tabs=(arr,selected,func)=>`<div class="tabs">${arr.map((s,j)=>`<button aria-pressed="${selected===j}" onclick="${func}(${j})">${s}</button>`).join('')}</div>`
const tab=j=>{view.tab=j;view.offset=0;render()}
function paged(headers,rows,fn,limit=9){
  if(!rows.length){view.offset=0;return empty('未找到匹配记录','请修改筛选条件或扩大时间范围')}
  const index=Math.min(view.offset||0,Math.floor((rows.length-1)/limit))
  view.offset=index
  const first=index*limit
  return table(headers,rows.slice(first,first+limit),fn)+`<div class="pager"><small>共 ${rows.length} 条　${index+1} / ${Math.ceil(rows.length/limit)} 页</small>
  <button class="btn" ${index?'':'disabled'} onclick="move(${index-1})">上一页</button>
  <button class="btn" ${first+limit<rows.length?'':'disabled'} onclick="move(${index+1})">下一页</button></div>`
}
function move(offset){view.offset=offset;render()}
function filters(items,placeholder){
  return `<button class="mobileFilters btn" onclick="showFilters()">${filterSummary()}</button><div class="filters"><label class="search">${I('Search')}<input aria-label="搜索" type="search" placeholder="${placeholder}" value="${esc(view.q||'')}" oninput="filterBy('q',this.value)"></label>
  ${items.map(([name,opts,key])=>choose(name,opts,view[key]||0,`filterBy('${key}',this.selectedIndex)`)).join('')}
  ${page===2?`<input type="number" min="0" aria-label="最小耗时" placeholder="最小耗时 ms" value="${esc(view.min||'')}" oninput="filterBy('min',this.value)">`:''}
  ${button('重置','resetFilters()','link')}</div>`
}
function filterBy(key,value){
  view[key]=value;view.offset=0;refreshResults()
  if(innerWidth<=740&&document.querySelector('dialog .filters')){
    $('.mobileFilters').innerHTML=filterSummary()
  }
}
function filterSummary(){
  const count=['level','module','apiFilter','code','q','min','errors'].filter(k=>view[k]).length
  return I('ListFilter')+'筛选'+(count?' · '+count:'')
}
function showFilters(){
  const form=$('main .filters')
  modal('筛选条件','<div class="place"></div>'+button('查看结果','closeFilters()','btn solid'))
  $('dialog .place').append(form)
  $('dialog').addEventListener('close',()=>{if($('#results')&&form.isConnected)$('#results').before(form)},{once:true})
}
function closeFilters(){$('dialog').close()}

function resetFilters(){if($('dialog').open){$('dialog .filters')?.remove();$('dialog').close()}view={tab:view.tab,related:view.related};render()}
function find(...values){return values.join(' ').toLowerCase().includes((view.q||'').trim().toLowerCase())}
function refreshResults(){$('#results').innerHTML=({1:rankRows,2:traceRows,3:logRows})[page]()}
function scenarioChanged(i){
  scenario=i
  if(i===6||i===10){scope=0;view={};go(i===6?0:6)}
  else render()
}
function custom(){
  const start=stamp(end-minutes)
  modal('自定义时间范围',`<form class="stack" onsubmit="applyRange(event)">
    <small>模拟当天 · UTC+8　可选 00:00 至 ${stamp(clock)}，最长 60 分钟</small>
    <label>开始时间　<input required type="time" name="start" value="${start}"></label>
    <label>结束时间　<input required type="time" name="end" value="${stamp(end)}"></label>
    <div class="error" role="alert"></div><button class="btn solid">应用范围</button></form>`)
}
function applyRange(e){
  e.preventDefault()
  const f=e.target.elements,start=f.start.valueAsNumber/60000,stop=f.end.valueAsNumber/60000
  if(stop>clock||start>=stop||stop-start>60){$('.error').textContent='请选择有效的 1 至 60 分钟区间';return}
  $('dialog').close();setRange(start,stop)
}
function setRange(start,stop){
  end=stop;minutes=end-start;view.offset=0
  if(stop!==clock){auto=0;clearInterval(timer)}
  render()
}
function selectPeriod(i){if(i===3){render();custom()}else setRange(clock-[5,15,60][i],clock)}
function autoRefresh(i){
  clearInterval(timer);auto=i
  if(i)timer=setInterval(()=>{if(!$('dialog').open&&!document.hidden&&!document.activeElement.matches('input,select')&&!view.trace&&view.incident==null&&page!==7)refresh(false)},[0,15000,30000,60000][i])
}
function refresh(manual=true){
  if(clock<1439)clock++
  if(!manual||end===clock-1)end=clock
  render()
  if(manual)toast('模拟查询已更新 · '+stamp(clock))
}
function title(){
  const preset=end===clock?[5,15,60].indexOf(minutes):-1
  const state=['数据完整','无请求','查询失败','数据已过期','未采样','部分数据','权限受限','结果不完整','加载中','未接入','仅审计权限'][scenario]
  return `<div class="row title"><div><h1>${labels[page]}</h1><div class="sub">${I('Clock3')}${stamp(end-minutes)} – ${stamp(end)} (UTC+8)　·　${page>5?'WearBase':'Traceway'}
  <span class="state ${scenario?'muted':''}">${I(scenario?'TriangleAlert':'CircleCheck')}${state}</span></div></div>
  <div class="tools">${page<2&&view.api==null&&scenario!==6?choose('范围',scopes,scope,'scope=this.selectedIndex;view.offset=0;render()'):''}
  ${page!==7?choose('时间范围',['近 5 分钟','近 15 分钟','近 1 小时','自定义时间…',...(preset<0?['已选 '+minutes+' 分钟']:[])],preset<0?4:preset,'selectPeriod(this.selectedIndex)'):''}
  ${page!==7?choose('自动刷新',['手动刷新','每 15 秒','每 30 秒','每 60 秒'],auto,'autoRefresh(this.selectedIndex)'):''}
  <button class="btn solid" onclick="refresh()">${I('RotateCw')}刷新</button></div></div>`
}
function statusScreen(){
  if(!allow(page))return empty('无权查看此页面','请切换模拟角色或返回已授权页面')
  if(page>=6)return ''
  if(scenario===8)return empty('正在加载监控数据','等待查询返回，暂不展示统计结果')
  if(scenario===2||scenario===9||scenario===3){
    const reason=scenario===2?'Traceway 暂时不可用':scenario===9?'尚未接入 Traceway':'采集延迟 12 分钟'
    return empty(reason,scenario===3?'最后采集 '+stamp(clock-12)+'，数据已过期，暂不判断健康状态。':'没有可用数据，无法判断健康状态。')+button('恢复正常模拟','scenarioChanged(0)')
  }
  if(unsampled()&&page===2)return empty('当前窗口未采样调用链','仍可独立查询日志')
  return ''
}

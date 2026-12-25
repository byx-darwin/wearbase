const $ = s => document.querySelector(s)
const pages = ['overview','endpoints','traces','logs','postgres','redis','incidents','alerts']
const labels = ['监控总览','接口监控','调用链追踪','日志检索','PostgreSQL','Redis','故障事件','告警配置']
const glyphs = ['Gauge','ChartNoAxesCombined','Workflow','ScrollText','Database','Layers','TriangleAlert','Bell']
const I = key => icons[key]
const dot = color => `<i class="dot" style="background:${color}"></i>`
const colors = ['#108467','#4b7dd3','#df9038','#d25a47']
const legend = (items, palette=colors) => `<div class="legend">${items.map((v,j)=>`<span>${dot(palette[j])}${v}</span>`).join('')}</div>`
const link = (n,label='查看全部')=>`<a class="link" href="#${pages[n]}">${label}${I('ChevronRight')}</a>`
const heading = (title,actions='')=>`<div class="row"><h2>${title}</h2>${actions}</div>`
const fmt = n=>Math.round(n).toLocaleString('en-US')
let page=0,minutes=15,scope=0,selected=3,focused=0,revision=0,clock=14*60+30,noticeTimer
const stamp = t=>[Math.floor(t/60),t%60].map(x=>String(x).padStart(2,'0')).join(':')
const spanTime = ()=>stamp(clock-2)+':36.128'
const services=['全服务','管理 Web','业务 API']
function toast(message){
  clearTimeout(noticeTimer)
  $('#notice').textContent=message; $('#notice').hidden=false
  noticeTimer=setTimeout(()=>$('#notice').hidden=true,2400)
}
function toggleNav(){document.body.classList.toggle('fold');document.querySelectorAll('.chart').forEach(draw)}
function refresh(){revision++;clock++;render();toast('模拟时间已前进 1 分钟')}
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
function title(){
  const choose=(name,values,index,handler)=>`<select aria-label="${name}" onchange="${handler}">${values.map((s,j)=>`<option ${j===index?'selected':''}>${s}</option>`).join('')}</select>`
  return `<div class="row"><div><h1>${labels[page]}</h1>
  <div class="sub">${I('Clock3')}${stamp(clock-minutes)} – ${stamp(clock)} (UTC+8)　·　Traceway <span class="state">${I('CircleCheck')}数据完整</span></div></div>
  <div class="tools">${page<2?choose('范围',services,scope,'scope=this.selectedIndex;focused=scope===2?2:0;render()'):''}
  ${page!==7?choose('时间范围',['近 5 分钟','近 15 分钟','近 1 小时'],[5,15,60].indexOf(minutes),'minutes=[5,15,60][this.selectedIndex];render()'):''}
  <button class="btn solid" onclick="refresh()">${I('RotateCw')}刷新</button></div></div>`
}
const metrics=arr=>`<section class="panel metrics">${arr.map(([name,val,unit,note,icon])=>`<div class="metric"><div class="label">${I(icon)}${name}</div><div class="value">${val}<span class="unit">${unit}</span></div><div class="note">${note}</div></div>`).join('')}</section>`
const scale=()=>[1,.38,.62][scope]*(1+revision%5*.013)
const volume=()=>scale()*minutes/15
function httpMetrics(){
  const num=Math.round(28436*volume()),errors=Math.round(34*volume())
  return metrics([['请求量',fmt(num),'','4xx 请求　'+fmt(291*volume()),'Activity'],['QPS',(num/(minutes*60)).toFixed(2),'','峰值　'+(48.6*scale()).toFixed(1)+' 次/秒','Gauge'],['P95 耗时',126,'ms','P50　42 ms','Timer'],['P99 耗时',284,'ms','平均　58 ms','Clock3'],['5xx 错误率',(errors/num*100).toFixed(2),'%','5xx 请求　'+errors,'TriangleAlert']])
}
const traffic=[25,28,26,31,32,29,33,37,34,32,35,33,28,30,29,34,36,31,32,37,43,47,40,38,33,36,32,28,32,31,35,37,34,38,43,39,35,34,29,30,27,31,34,29,31,33]
const latency=[184,201,178,192,207,194,156,169,186,235,198,185,165,192,172,180,205,194,212,237,288,349,281,239,218,224,182,161,171,202,233,208,228,237,280,252,205,213,186,180,207,182,214,203,236,222]
function graph(name,kind,names,palette,stats){
  return `<section class="panel">${heading(name,legend(names,palette))}<div class="chart" data-chart="${kind}"></div><div class="chartSummary">${stats.map(([t,v])=>`<span>${t}<b>${v}</b></span>`).join('')}</div></section>`
}
function draw(el){
  const type=el.dataset.chart, req=type==='requests', db=type==='db', pg=page===4
  const w=el.clientWidth,h=el.clientHeight,left=34,right=w-17,top=14,bottom=h-26
  const max=db?(pg?4:2):req?(scope===1?24:scope===2?40:60):400
  const palette=req?[colors[0],colors[2],colors[3]]:colors
  const keys=db?['平均','P95','P99']:req?['QPS','4xx/s','5xx/s']:['P50','P95','P99']
  const data=traffic.map((_,j)=>{
    const k=(j+revision+(minutes===15?0:7))%traffic.length,t=traffic[k],l=latency[k]
    return req?[t*scale(),(t>39?1.85:.15+k%6*.05)*scale(),(t>40?.38:.01)*scale()]:db?[l*.0018,l*.003,l*.009].map(v=>v*(pg?1:.5)):[l*.19+k%6,l*.5+k%4*5,l]
  })
  const x=j=>left+(right-left)*j/(data.length-1),y=v=>bottom-(bottom-top)*v/max
  let svg=`<svg role="img" aria-label="${keys.join('、')}趋势" viewBox="0 0 ${w} ${h}"><defs><linearGradient id="fill-${type}" x2="0" y2="1"><stop stop-color="#209e7d" stop-opacity=".21"/><stop offset="1" stop-color="#209e7d" stop-opacity=".02"/></linearGradient></defs>`
  for(let j=0;j<=4;j++){
    const v=max*j/4
    svg+=`<path d="M${left} ${y(v)} H${right}" fill="none" stroke="#dce6e1" stroke-dasharray="${j?'3 4':'0'}"/><text x="${left-8}" y="${y(v)+4}" text-anchor="end">${v}</text>`
  }
  const ticks=w<370?3:5
  for(let j=0;j<=ticks;j++)svg+=`<text x="${left+(right-left)*j/ticks}" y="${h-4}" text-anchor="middle">${stamp(clock-Math.round(minutes*(1-j/ticks)))}</text>`
  for(let i=0;i<3;i++){
    const path=data.map((p,j)=>(j?'L':'M')+x(j)+' '+y(p[i])).join(' ')
    if(!i)svg+=`<path d="${path} V${bottom} H${left} Z" fill="url(#fill-${type})"/>`
    svg+=`<path d="${path}" stroke="${palette[i]}" fill="none" stroke-linejoin="round" stroke-width="${req&&i?1.6:2.2}"/>`
  }
  el.innerHTML=svg+'<g></g></svg><div class="tip" hidden></div>'
  const tip=el.querySelector('.tip'),cursor=el.querySelector('g')
  el.onpointermove=e=>{
    const j=Math.min(data.length-1,Math.max(0,Math.round((e.clientX-el.getBoundingClientRect().left-left)/(right-left)*(data.length-1))))
    cursor.innerHTML=`<path d="M${x(j)} ${top}V${bottom}" stroke="#719082" stroke-dasharray="4 3"/>`+data[j].map((v,k)=>`<circle cx="${x(j)}" cy="${y(v)}" r="4" fill="${palette[k]}" stroke="white"/>`).join('')
    tip.hidden=false;tip.textContent=stamp(clock-Math.round(minutes*(1-j/(data.length-1))))+'\n'+keys.map((key,k)=>key+'   '+data[j][k].toFixed(2)+(req?'':' ms')).join('\n')
    tip.style.left=(x(j)>w/2?x(j)-tip.offsetWidth-12:x(j)+12)+'px'
  }
  el.onpointerleave=()=>{tip.hidden=true;cursor.innerHTML=''}
}
const charts=()=>`<div class="duo">
${graph('请求趋势 · 次/秒','requests',['总请求','4xx','5xx'],[colors[0],colors[2],colors[3]],[['请求总量',fmt(28436*volume())],['4xx',fmt(291*volume())],['5xx',fmt(34*volume())]])}
${graph('耗时趋势 · ms','latency',['P50','P95','P99'],colors,[['P50','42 ms'],['P95','126 ms'],['P99','284 ms']])}</div>`
const apis=[
  ['IamService/ListUsers',1840,286,'0.16%',1],['AuditService/ListRecords',986,241,'0.20%',1],['DeviceService/SyncData',4126,198,'0.12%',2],['AuthService/StartLogin',1630,172,'0.31%',1],['HealthService/GetSummary',2691,153,'0.07%',2],['MemberService/GetProfile',3260,139,'0.06%',2],['StorageService/ListBuckets',514,126,'0.00%',1],['DeviceService/GetStatus',3814,105,'0.08%',2],['HealthService/ListRecords',2506,98,'0.12%',2],['IamService/ListRoles',1117,82,'0.09%',1]
]
function table(headers,rows,action=''){
  return `<div class="scroll"><table><thead><tr>${headers.map(h=>`<th class="${h.startsWith('>')?'num':''}">${h.replace(/^>/,'')}</th>`).join('')}</tr></thead><tbody>${rows.map((row,j)=>`<tr ${action?`data-action tabindex="0" onclick="${action}(${j})" onkeydown="if(event.key==='Enter')this.click()"`:''}>${row.map((v,i)=>`<td data-label="${headers[i].replace(/^>/,'')}" class="${headers[i].startsWith('>')?'num':''}">${v}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`
}
const filtered=()=>apis.filter(a=>!scope||a[4]===scope)
function goTrace(j){focused=apis.indexOf(filtered()[j]);selected=3;location.hash='traces'}
function ranking(all=false){
  const list=filtered().slice(0,all?10:5)
  return `<section class="panel">${heading(all?'接口排行':'慢接口排行',all?'<small>按 P95 降序</small>':link(1))}
  ${table(['接口','>请求量','>P95','>5xx 错误率',''],list.map(([name,c,p,r])=>[name,fmt(c*minutes/15),`<span class="bar"><i style="width:${p/3}%"></i></span>${p} ms`,r,I('ChevronRight')]),'goTrace')}</section>`
}
const deps=()=>`<section class="panel">${heading('依赖与采集状态','<small>全站</small>')}
${[['Database','PostgreSQL','平均探测 0.93 ms','postgres',''],['Layers','Redis','平均探测 0.38 ms','redis','redis'],['Radio','Traceway','最近采集 '+stamp(clock)+':00','','tele']].map(([icon,name,desc,url,cls])=>`<${url?'a href="#'+url+'"':'div'} class="dep"><span class="symbol ${cls}">${I(icon)}</span><div><b>${name}</b><small>${desc}</small></div><span class="state">${dot('#159666')}${url?'正常':'采集中'}</span></${url?'a':'div'}>`).join('')}</section>`
function overview(){
  return httpMetrics()+charts()+`<div class="split">${ranking()}${deps()}</div>`+incidents(true)
}
const traceId=()=> '9ef42ba8572cde1f86b872fd3041ad7'+focused
const reqId=()=> 'wb-46d37ac6-b19'+focused
function spans(){
  const [name,,duration]=apis[focused]
  return [[name,0,286,0],['Redis · GET',6,8,2],['PostgreSQL · SELECT',21,36,1],['PostgreSQL · SELECT',63,148,1],['Redis · EVALSHA',219,19,2],['PostgreSQL · COMMIT',245,23,1]].map(([n,s,d,t])=>[n,Math.round(s*duration/286),Math.round(d*duration/286),t])
}
function trace(){
  const nodes=spans(),total=nodes[0][2],max=Math.ceil(total/50)*50
  const [n,s,d,type]=nodes[selected]
  const attrs=arr=>`<div class="traceinfo">${arr.map(([k,v])=>`<div><small>${k}</small><span>${v}</span></div>`).join('')}</div>`
  return `<section class="panel">${heading(`<span class="line">${nodes[0][0]} <span class="ok">HTTP 200</span></span>`,`<div class="tools"><button class="btn" onclick="traceList()">${I('ListFilter')}选择链路</button>${link(3,'查看关联日志')}</div>`)}
  ${attrs([['Trace ID','<code>'+traceId()+'</code>'],['开始时间',spanTime()],['总耗时','<b>'+total+' ms</b>'],['节点数',nodes.length],['请求 ID','<code>'+reqId()+'</code>']])}</section>
  <section class="panel">${heading('调用瀑布图',legend(['WearBase','PostgreSQL','Redis']))}
  <div class="spanrow axis"><span>调用节点</span><div class="scale">${Array.from({length:6},(_,i)=>`<span style="left:${i*20}%">${i*max/5}</span>`).join('')}</div><span class="num">耗时</span></div>
  ${nodes.map(([name,start,len,t],i)=>`<button class="spanrow pick ${selected===i?'selected':''}" onclick="selectSpan(${i})" aria-pressed="${i===selected}"><span class="node" style="padding-left:${i?25:0}px;color:${['#126550','#285caa','#965614'][t]}">${I(['Server','Database','Layers'][t])}${name}</span><span class="track"><i style="left:${100*start/max}%;width:${100*len/max}%;background:${colors[t]}"></i></span><span class="num">${len} ms</span></button>`).join('')}</section>
  <section class="panel" id="node">${heading('节点详情　'+n,'<span class="ok">成功</span>')}
  ${attrs([['节点类型',type?'CLIENT':'SERVER'],['开始偏移',s+' ms'],['持续时间',d+' ms'],['占总耗时',(d/total*100).toFixed(1)+'%'],['组件',['WearBase','PostgreSQL','Redis'][type]],['Span ID','<code>ac2bf0457cfd8c1'+selected+'</code>']])}</section>`
}
function selectSpan(n){selected=n;render();if(innerWidth<=740)$('#node').scrollIntoView({block:'nearest'})}
function modal(title,body){
  const dialog=$('dialog')
  dialog.innerHTML=heading(title,`<button class="wb-icon-button" aria-label="关闭" onclick="this.closest('dialog').close()">${I('X')}</button>`)+body
  dialog.showModal()
}
function traceList(){
  modal('选择链路',`<input aria-label="筛选链路" placeholder="搜索接口" oninput="filterRows(this)" style="width:100%;margin-bottom:12px">`+table(['接口','耗时'],apis.map(a=>[a[0],a[2]+' ms']),'chooseTrace'))
}
function filterRows(el){el.closest('dialog,section').querySelectorAll('tbody tr').forEach(r=>r.hidden=!r.textContent.toLowerCase().includes(el.value.toLowerCase()))}
function chooseTrace(j){focused=j;selected=3;$('dialog').close();render()}
const entries=[['INFO','http','请求完成'],['INFO','postgres','事务已提交'],['INFO','redis','命令执行完成'],['WARN','postgres','查询耗时超过 100 ms'],['INFO','http','请求已接收']]
function logs(){
  return `<section class="panel">${heading('关联日志',link(2,'返回调用链'))}
  <div class="pad stack"><code>Trace ID　${traceId()}</code><input type="search" placeholder="筛选级别、模块或事件" aria-label="本地筛选日志" oninput="filterRows(this)"></div>
  ${table(['发生时间','级别','模块','事件','请求 ID'],entries.filter(e=>e[0]!=='WARN'||spans()[3][2]>100).map(([lv,m,t],j)=>[spanTime().slice(0,-3)+(128+[286,268,238,211,0][j]*apis[focused][2]/286|0),`<span class="${lv==='WARN'?'warn':'ok'}">${lv}</span>`,m,t,reqId()]),'logDetail')}</section>`
}
function logDetail(j){const e=entries.filter(e=>e[0]!=='WARN'||spans()[3][2]>100)[j];modal('日志详情',`<div class="stack"><b>${e.join('　')}</b><p>${apis[focused][0]}</p><code>${traceId()}</code>${link(2,'查看链路')}</div>`)}
function dependency(pg){
  const samples=minutes*6
  return metrics([['平均探测',pg?'0.93':'0.38','ms',samples+' 次探测','Timer'],['失败率','0','%','无失败样本','Activity'],['平均连接',pg?12:36,'',pg?'当前数据库':'Redis 实例','Network'],[pg?'缓存命中率':'命中率',pg?'99.8':'98.1','%',pg?'回滚 0.02/s':'淘汰 0/s','Gauge'],[pg?'提交速率':'命令速率',pg?24.3:536,'/s',pg?'死锁 0/s':'内存 128 MB','ChartNoAxesCombined']])+
  graph('探测延迟 · ms','db',['平均','P95','P99'],colors,[['范围',pg?'当前数据库':'整台实例'],['样本',samples]])+
  `<section class="panel">${heading('慢操作样本',link(2,'查看调用链'))}${table(['操作','发生时间','耗时','关联接口'],(pg?[3,2,5]:[4,1]).map(i=>[spans()[i][0],spanTime().split('.')[0],spans()[i][2]+' ms',apis[focused][0]]),'slowSpan')}</section>`
}
function slowSpan(j){selected=(page===4?[3,2,5]:[4,1])[j];location.hash='traces'}
const events=[['登录接口返回 503','已恢复','AuthService/StartLogin'],['Redis 探测延迟升高','诊断中','Redis'],['服务进程重启','已诊断','WearBase']]
function incidents(short=false){
  return `<section class="panel">${heading(short?'最近故障':'故障列表',short?link(6):'<small>全站 · 模拟事件</small>')}${table(['发生时间','故障摘要','组件','状态',''],events.slice(0,short?1:3).map(([t,s,m],j)=>[stamp(clock-j-2)+':12',t,m,`<span class="${j===1?'warn':'ok'}">${s}</span>`,I('ChevronRight')]),'incidentDetail')}</section>`
}
function incidentDetail(j){
  modal('故障详情',`<div class="stack"><h3>${events[j][0]}</h3><p>${events[j][2]}　·　${events[j][1]}</p><p>${['上游服务短暂不可用，随后探测恢复正常。','连续三次探测超过阈值，正在分析。','检测到进程重启，后续探测正常。'][j]}</p><small>模拟记录，仅预览。未触发诊断、审批或推送。</small></div>`)
}
const rules=[['服务错误率','5xx 比例 > 1%','5 分钟',true],['接口响应时间','P95 > 500 ms','5 分钟',true],['PostgreSQL 探测','连续失败 3 次','30 秒',true],['Redis 内存','使用率 > 85%','10 分钟',false]]
function alerts(){
  return `<section class="panel">${heading('告警规则','<small>仅当前页面生效，刷新页面后重置</small>')}${table(['规则','触发条件','观察窗口','模拟状态','操作'],rules.map(([n,c,w,on],j)=>[n,c,w,on?'<span class="ok">已启用</span>':'已停用',`<button onclick="rules[${j}][3]=!rules[${j}][3];render();toast('仅更改预览，未发送通知')">${on?'停用':'启用'}</button>`]))}</section>`
}
function render(){
  page=Math.max(0,pages.indexOf(location.hash.slice(1)))
  document.title=labels[page]+' · WearBase 本地预览'
  shell()
  $('main').innerHTML=title()+[overview,()=>charts()+ranking(true),trace,logs,()=>dependency(true),()=>dependency(false),incidents,alerts][page]()
  document.querySelectorAll('.chart').forEach(draw)
}
window.onhashchange=()=>{$('dialog').close();render();scrollTo(0,0)}
window.onresize=()=>document.querySelectorAll('.chart').forEach(draw)
render()

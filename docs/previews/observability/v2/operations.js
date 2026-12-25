// All changes in this file are in-memory transitions for the prototype only.
const incidentsData=[
  {name:'登录接口返回 503',component:'AuthService/StartLogin',minute:base-2,status:'待审批',cause:'身份服务返回 503。模拟诊断发现登录渠道判断条件反向，需核对该请求对应版本。',req:(base-2)*100+3},
  {name:'Redis 探测延迟升高',component:'Redis',minute:base-8,status:'已恢复',cause:'依赖探测出现短时延迟，后续探测正常。未记录关联请求。'},
  {name:'服务进程重启',component:'WearBase',minute:base-12,status:'已诊断',cause:'进程恢复后已补报重启事件，没有可关联的请求。'}
]
const operations=['等待诊断','诊断中','待审批']
const incidentHistory=[operations.slice(),['等待诊断','诊断中','已恢复'],['等待诊断','诊断中','已诊断']]
const attempts=[]
function emit(subject,state,delivery='模拟已送达'){
  attempts.unshift({subject,state,delivery,time:stamp(clock),seq:attempts.length+1,incident:null})
}
for(const i of [2,1,0]){
  incidentHistory[i].forEach((state,j)=>{
    emit(incidentsData[i].name,state)
    attempts[0].incident=i
    attempts[0].time=stamp(incidentsData[i].minute)+':'+pad(12+j*9)
  })
}
function incidents(short=false){
  if(!short&&view.incident!=null)return incidentDetail(view.incident)
  const list=incidentsData.map((r,i)=>({...r,i})).filter(r=>r.minute>=end-minutes&&r.minute<end)
  const rows=list.map(r=>[stamp(r.minute)+':12',r.name,r.component,badge(r.status,r.status==='待审批'?'warn':r.status==='验证失败'?'fail':'ok'),I('ChevronRight')])
  return `<section class="panel">${heading(short?'最近故障':'故障列表',short?link(6):'<small>全站 · 模拟事件</small>')}
    ${rows.length?table(['发生时间','故障摘要','组件','处理状态',''],short?rows.slice(0,2):rows,'openIncident'):empty('所选窗口内无故障')}</section>`
}
function openIncident(index){
  const item=incidentsData.filter(r=>r.minute>=end-minutes&&r.minute<end)[index]
  go(6,{incident:incidentsData.indexOf(item)})
}
function deliveries(rows){
  return table(['时间','来源','独立状态','目标','投递结果'],rows.map(r=>[r.time,esc(r.subject),r.state,'DSH · 企业微信群',badge(r.delivery,r.delivery.includes('重试')?'warn':'ok')]))
}
function incidentDetail(i){
  const r=incidentsData[i],t=byId(r.req),chain=incidentHistory[i]
  const available=t&&![2,3,8,9].includes(scenario)
  const links=!allow(1)?'':`<div class="tools">
    ${button('相关时段指标',`inspectTime(${i})`)}
    ${available&&!unsampled()?button('关联调用链',`go(2,{trace:${t.id},node:3})`):''}
    ${available?button('关联日志',`go(3,{related:${t.id},tab:1})`):''}</div>`
  const patch=i===0?`<section class="panel">${heading('修复补丁','<small>示例基线 62adac41 · 补丁 37ef0b6a</small>')}
    <div class="diff"><code>auth.rs　·　登录渠道校验</code>
      <code class="minus">− if verifier.supports(provider) {</code>
      <code class="plus">+ if !verifier.supports(provider) {</code></div>
    <div class="row"><small>仅模拟审批和 Docker 验证，不修改代码、推送或上线。</small>
    ${r.status==='待审批'?scenario===10?'<small>当前角色无审批权限</small>':`<div class="tools">${button('拒绝补丁','decision(false)')+button('批准验证','decision(true)','btn solid')}</div>`:badge(r.status)}</div></section>`:''
  return `<section class="panel">${heading(r.name,button('返回列表','backTo(6)'))}
    ${fields([['发生时间',stamp(r.minute)+':12'],['组件',r.component],['当前状态',r.status],['请求 ID',allow(2)&&t?t.req:'—']])}
    <div class="pad">${links}</div></section>
    <section class="panel">${heading('AI 诊断报告','<small>模拟诊断</small>')}<p class="pad">${r.cause}</p>
    <div class="flow">${chain.map(s=>badge(s,s==='待审批'?'warn':'info')).join(I('ChevronRight'))}</div></section>
    ${patch}
    ${r.verification?`<section class="panel">${heading('Docker 隔离验证结果',badge(r.status))}<p class="pad">${r.verification}</p></section>`:''}
    ${allow(7)?`<section class="panel">${heading('企业微信通知记录','<small>每次状态变化独立记录</small>')}${deliveries(attempts.filter(a=>a.incident===i).reverse())}</section>`:''}`
}
function inspectTime(i){
  const r=incidentsData[i]
  go(0);scope=0;minutes=5;end=Math.min(clock,r.minute+3);autoRefresh(0);render()
}
function decision(approve){
  modal(approve?'确认模拟审批':'确认模拟驳回',`<div class="stack"><p>登录接口返回 503 · 补丁 37ef0b6a</p>
    ${approve?choose('模拟验证结果',['Docker 验证通过','Docker 验证失败'],0,''):'<p>驳回后该事件不进入验证。</p>'}
    ${button('确认模拟',`decide(${approve})`,'btn solid')}</div>`)
}
function decide(approve){
  const r=incidentsData[0]
  if(r.status!=='待审批'||scenario===10)return
  const fail=approve&&$('dialog select').selectedIndex===1
  const next=approve?['已批准','验证中',fail?'验证失败':'MR 草稿已准备']:['已驳回']
  next.forEach(s=>{r.status=s;incidentHistory[0].push(s);emit(r.name,s);attempts[0].incident=0})
  if(approve)r.verification=fail?'模拟回归用例失败，已停止准备 MR。':'模拟离线构建与回归通过，MR 草稿等待人工检查。'
  $('dialog').close();render()
}
const kinds=['5xx 错误率','接口 P95','PostgreSQL 平均探测','Redis 平均探测','Redis 内存']
const units=['%',' ms',' ms',' ms',' MB']
const rules=[
  {name:'服务错误率',kind:0,limit:1,period:5,on:true},
  {name:'接口响应时间',kind:1,limit:500,period:5,on:true},
  {name:'数据库探测延迟',kind:2,limit:2,period:5,on:true},
  {name:'Redis 内存占用',kind:4,limit:180,period:15,on:false}
]
let channel=false
const historyRows=[['14:26','数据库探测延迟','恢复','模拟历史'],['14:22','数据库探测延迟','触发','模拟历史']]
function alerts(){
  const j=view.tab||0
  const content=[
    ()=>heading('告警规则',button('新建规则','editRule(-1)','btn solid'))+
      table(['名称','范围','触发条件','窗口','状态','操作'],rules.map((r,i)=>[esc(r.name),['全服务','全服务','当前库','共享实例','共享实例'][r.kind],
        kinds[r.kind]+' > '+r.limit+units[r.kind],r.period+' 分钟',badge(r.on?'已启用':'已停用',r.on?'ok':'info'),
        `<div class="tools">${button('编辑',`editRule(${i})`,'link')+button('试算',`trial(${i})`,'link')+button(r.on?'停用':'启用',`toggleRule(${i})`,'link')}</div>`])),
    ()=>heading('告警历史')+table(['时间','规则','变化','说明'],historyRows.map(r=>r.map(esc))),
    ()=>heading('通知渠道',badge(channel?'模拟已启用':'模拟已关闭','info'))+
      fields([['发送方','本机 DSH'],['接收方','WearBase 测试告警'],['投递方式','每次状态变化单独推送'],['结果未知','重试并标注可能重复']])+
      `<div class="row"><small>仅控制模拟阈值告警，故障处理通知独立记录。</small>${button(channel?'关闭模拟渠道':'启用模拟渠道','channel=!channel;render()')}</div>`,
    ()=>heading('投递记录','<small>仅模拟 · 每个状态一条记录</small>')+deliveries(attempts)
  ]
  return `<div class="warning">所有配置仅保存在当前页面内存中。不会连接 DSH 或向企业微信发送消息。</div>
    <section class="panel">${tabs(['告警规则','告警历史','通知渠道','投递记录'],j,'tab')}${content[j]()}</section>`
}
function editRule(i){
  const r=rules[i]||{kind:0,period:5,name:'',limit:1}
  modal(i<0?'新建规则':'编辑规则',`<form class="stack" onsubmit="saveRule(event,${i})">
    <label>规则名称<input name="label" required maxlength="32" value="${esc(r.name)}"></label>
    <label>指标${choose('指标',kinds,r.kind,'')}</label>
    <label>大于阈值<input name="limit" type="number" required min="0" step="0.01" value="${r.limit}"></label>
    <label>观察窗口${choose('观察窗口',['5 分钟','15 分钟','60 分钟'],[5,15,60].indexOf(r.period),'')}</label>
    <small>保存后规则默认停用。计量单位按指标使用百分比、毫秒或 MB。</small>
    <span role="alert" class="error"></span><button class="btn solid">保存模拟规则</button></form>`)
}
function saveRule(e,i){
  e.preventDefault()
  const f=e.target,sel=f.querySelectorAll('select'),name=f.elements.label.value.trim(),limit=Number(f.elements.limit.value),kind=sel[0].selectedIndex
  if(!name||rules.some((r,n)=>n!==i&&r.name===name)||(!kind&&limit>100)){$('.error').textContent='请检查名称是否重复或为空，百分比不得超过 100';return}
  rules[i<0?rules.length:i]={name,kind,period:[5,15,60][sel[1].selectedIndex],limit,on:false}
  historyRows.unshift([stamp(clock),name,i<0?'新建':'修订','规则已停用'])
  $('dialog').close();render()
}
function toggleRule(i){
  modal('确认状态变更',`<div class="stack"><p>${esc(rules[i].name)} · ${rules[i].on?'停用后暂停评估，不视为自然恢复':'启用后可模拟阈值变化'}</p>${button('确认模拟',`switchRule(${i})`,'btn solid')}</div>`)
}
function switchRule(i){
  const r=rules[i];r.on=!r.on;historyRows.unshift([stamp(clock),r.name,r.on?'启用':'停用','手动操作'])
  $('dialog').close();render()
}
function trial(i){
  const r=rules[i],window=Array.from({length:r.period},(_,j)=>minuteData(clock-r.period+j))
  const t=aggregate(window).total,d=probeSummary(window.flatMap(b=>b.probes))
  const unknown=[2,3,7,8,9].includes(scenario)||(noInfo()&&r.kind===4)||(noRequests()&&r.kind<2)
  const v=[t.rate,t.p95,d.pg,d.redis,d.mem][r.kind]
  const result=unknown?'数据不足，无法判断':v>r.limit?'超过阈值':'未超过阈值'
  modal('规则试算',`<div class="stack"><strong>${esc(r.name)}</strong><p>近 ${r.period} 分钟 · ${kinds[r.kind]} > ${r.limit}${units[r.kind]}</p>
    <p>${unknown?'':v.toFixed(2)+units[r.kind]+'　'}${result}</p><small>单次试算不会改变状态。可单独演示连续越限和恢复。</small>
    ${r.on&&!unknown?button('模拟触发与恢复',`demoAlert(${i})`):''}</div>`)
}
function demoAlert(i){
  for(const s of ['触发','恢复']){
    const name=rules[i].name
    historyRows.unshift([stamp(clock),name,s,'模拟连续窗口'])
    if(channel)emit(name,s)
  }
  $('dialog').close();tab(1);toast(channel?'已生成两条模拟投递记录':'模拟渠道关闭，仅记录历史')
}

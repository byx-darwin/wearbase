// Deterministic offline fixtures. Time keys are minutes of the simulated local day.
const catalog = [
  ['IamService/ListUsers','管理 Web',112,91],
  ['AuditService/ListRecords','管理 Web',79,75],
  ['DeviceService/SyncData','设备',254,68],
  ['AuthService/StartLogin','管理 Web',136,62],
  ['HealthService/GetSummary','小程序',204,47],
  ['MemberService/GetProfile','App',219,42],
  ['StorageService/ListBuckets','管理 Web',43,39],
  ['DeviceService/GetStatus','设备',285,34],
  ['HealthService/ListRecords','App',156,30],
  ['IamService/ListRoles','管理 Web',69,22],
  ['MealService/ListEntries','小程序',154,33],
  ['ReportService/GetDaily','其他',63,55]
].map(([name,client,rate,latency],id)=>({name,client,rate,latency,id}))
const scopes=['全服务','管理 Web','业务 API','小程序','App','设备','其他']
const matches=(api,scope)=>scope===0||(scope===2?api.client!=='管理 Web':api.client===scopes[scope])
const base=870
const pad=(n,len=2)=>String(n).padStart(len,'0')
const stamp=m=>pad(Math.floor(m/60))+':'+pad(m%60)
const at=ms=>stamp(Math.floor(ms/60000))+':'+pad(Math.floor(ms/1000)%60)+'.'+pad(ms%1000,3)
const full=n=>n.toLocaleString('en-US')
const pct=n=>n==null?'—':n.toFixed(2)+'%'
const mean=arr=>arr.reduce((a,b)=>a+b,0)/arr.length
const quantile=(sorted,p)=>sorted[Math.ceil(sorted.length*p/100)-1]
const hex=(n,len)=>n.toString(16).padStart(len,'0')
const windowData=new Map()
function minuteData(m){
  if(windowData.has(m))return windowData.get(m)
  let seed=1234567+m*10987
  function rand(){
    seed=(Math.imul(seed,1664525)+1013904223)>>>0
    return seed/4294967296
  }
  const peak=Math.exp(-(((m-862)/1.25)**2))
  const traffic=0.88+rand()*.22+.16*Math.sin(m*1.5)+peak*.47
  const sampled=[]
  const byApi=catalog.map(api=>{
    const count=Math.round(api.rate*traffic*(.8+rand()*.4))
    const rows=[]
    for(let n=0;n<count;n++){
      const r=rand()
      let status=r<.0005+peak*.006?503:r<.006+peak*.017?404:200
      let duration=Math.round(api.latency*(.14+rand()**5*3.2)*(.85+rand()*.35+peak*.72)+3)
      const anchor=m===base-2&&n===0
      if(m===base-3&&n===0&&api.id===7)status=404
      if(anchor){
        if(api.id===3){status=503;duration=685}
        else {status=200;duration=[286,241,198,172,153,139,126,105,98,82,94,113][api.id]}
      }
      rows.push({status,duration})
      if(n===0){
        const start=m*60000+(anchor&&api.id===3?12128:anchor?36128+api.id*1100:Math.round(rand()*57000))
        const id=m*100+api.id
        sampled.push({api,start,id,duration,status,trace:'9ef42ba8572cde1f86b872fd'+hex(id,8),req:'wb-'+hex(id*1757,8)+'-'+hex(id%65536,4)})
      }
    }
    return rows
  })
  const probes=Array.from({length:6},()=>({
    pg:+(.32+.32*rand()+.25*Math.sin(m)+peak*1.6+rand()**9*1.3).toFixed(2),
    redis:+(.13+.17*rand()+.09*Math.sin(m/2)+peak*.56+rand()**9*.54).toFixed(2),
    pgConn:Math.round(8+rand()*5+peak*12),redisConn:Math.round(28+rand()*12+peak*8),
    pgHit:99.9-rand()*.4-peak*.6,redisHit:98.8-rand()*1.7-peak*3,
    commit:Math.round(24*traffic+rand()*4),rollback:rand()<.1?.1:0,deadlocks:0,
    commands:Math.round(460*traffic+rand()*100),evict:0,mem:Math.round(125+10*Math.sin(m*.33)+rand()*5+peak*16)
  }))
  const result={m,byApi,sampled,probes}
  windowData.set(m,result)
  if(windowData.size>125)windowData.delete(windowData.keys().next().value)
  return result
}
function summarize(rows,seconds){
  const count=rows.length
  const times=rows.map(r=>r.duration).sort((a,b)=>a-b)
  const bad=rows.filter(r=>r.status>=500).length
  const client=rows.filter(r=>r.status>=400&&r.status<500).length
  return {count,bad,client,qps:count/seconds,rate:count?bad*100/count:null,
    rate4:count?client*100/count:null,avg:count?mean(times):null,
    p50:quantile(times,50),p95:quantile(times,95),p99:quantile(times,99)}
}
function aggregate(window,scope=0,only=null){
  const ids=catalog.filter(a=>matches(a,scope)&&(only===null||a.id===only)).map(a=>a.id)
  const groups=window.map(b=>ids.flatMap(i=>b.byApi[i]))
  return {total:summarize(groups.flat(),window.length*60),series:groups.map(g=>summarize(g,60)),
    rank:ids.map(i=>({api:catalog[i],...summarize(window.flatMap(b=>b.byApi[i]),window.length*60)}))
      .filter(r=>r.count).sort((a,b)=>b.p95-a.p95||b.count-a.count||a.api.name.localeCompare(b.api.name))}
}
function probeSummary(samples){
  const stats={}
  for(const key of Object.keys(samples[0])){
    const values=samples.map(r=>r[key]).sort((a,b)=>a-b)
    stats[key]=mean(values)
    if(key==='pg'||key==='redis'){
      stats[key+'95']=quantile(values,95)
      stats[key+'99']=quantile(values,99)
    }
  }
  return stats
}
function nodes(t){
  const d=t.duration
  const fixture=t.status===503?
    [['Redis · GET',4,8,2],['PostgreSQL · SELECT',18,35,1],['HTTP · 身份服务',60,218,3]]:
    [['Redis · GET',6,8,2],['PostgreSQL · SELECT',21,36,1],['PostgreSQL · SELECT',63,148,1],['Redis · EVALSHA',219,19,2],['PostgreSQL · COMMIT',245,23,1]]
  return [[t.api.name,0,286,0],...fixture].map(([name,start,len,type],idx)=>{
    const offset=Math.round(start*d/286)
    const duration=Math.max(1,Math.round((start+len)*d/286)-offset)
    return {name,type,offset,duration,idx,start:t.start+offset,failed:(t.status>=400&&type===0)||(t.status===503&&type===3),id:hex(t.id*16+idx,16)}
  })
}
function eventsFor(t){
  const log=(time,level,module,text,idx)=>({time,level,module,text,t,idx})
  const result=[log(t.start,'INFO','http','请求已接收',0)]
  for(const n of nodes(t).slice(1)){
    const end=n.start+n.duration
    if(n.failed)result.push(log(end,'ERROR','identity','身份服务暂时不可用',n.idx))
    if(n.type===1&&n.duration>100)result.push(log(end,'WARN','postgres','查询耗时超过 100 ms',n.idx))
    if(n.name.endsWith('COMMIT'))result.push(log(end,'INFO','postgres','事务已提交',n.idx))
    if(n.type===2)result.push(log(end,'INFO','redis','命令执行完成',n.idx))
  }
  result.push(log(t.start+t.duration,t.status===503?'ERROR':'INFO','http','请求完成 · HTTP '+t.status,0))
  return result
}

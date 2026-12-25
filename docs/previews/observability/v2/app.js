// Keep private searches and request identifiers in the page's memory only.
const views=new Map()
let token=0,active=0
history.scrollRestoration='manual'
function remember(){
  if(active)views.set(active,{page,view:{...view},top:scrollY,end,minutes,scope})
}
function go(next,state={}){
  remember()
  $('dialog').close()
  const parent=active
  active=++token
  view={...state,parent}
  page=next
  history.pushState({token:active},'','#'+pages[page])
  render()
  scrollTo(0,0)
}
function backTo(n){
  if(views.get(view.parent)?.page===n)history.back()
  else go(n)
}
function restore(){
  remember()
  $('dialog').close()
  const saved=views.get(history.state?.token)
  if(saved){
    active=history.state.token
    page=saved.page;view={...saved.view};end=saved.end;minutes=saved.minutes;scope=saved.scope
  }else{
    active=++token;page=Math.max(0,pages.indexOf(location.hash.slice(1)));view={}
    history.replaceState({token:active},'',location.href)
  }
  if(scenario===6)scope=0
  render();scrollTo(0,saved?.top||0)
}
function render(){
  const focused=document.activeElement
  const aria=focused?.getAttribute('aria-label')
  const prevFolded=$('aside nav [role="button"]')?.getAttribute('aria-expanded')==='false'
  document.title=labels[page]+' · WearBase 交互预览 2'
  shell()
  if(prevFolded)foldMenu($('aside nav [role="button"]'))
  $('aside .wb-sidebar__account b').textContent=scenario===6?'总览访客':scenario===10?'审计员':'管理员'
  $('.wb-topbar__actions').innerHTML=`<span class="source">${I('Database')}模拟数据</span>${choose('模拟场景',scenarios,scenario,'scenarioChanged(this.selectedIndex)')}`
  document.querySelectorAll('nav a').forEach((a,j)=>{
    if(!allow(j)){a.remove();return}
    a.onclick=e=>{e.preventDefault();if(innerWidth<=960)document.body.classList.remove('fold');go(j)}
  })
  graphs=[];displayRows=[]
  const blocked=statusScreen()
  if(!blocked){
    buckets=Array.from({length:minutes},(_,j)=>minuteData(end-minutes+j))
    if(noRequests())buckets=buckets.map(b=>({...b,byApi:catalog.map(()=>[]),sampled:[]}))
    if(scenario===7)buckets=buckets.map(b=>({...b,byApi:b.byApi.map((rows,i)=>i<6?rows:[]),sampled:b.sampled.filter(t=>t.api.id<6)}))
    samples=buckets.flatMap(b=>b.sampled).sort((a,b)=>b.start-a.start)
    if(page<2)series=aggregate(buckets,scope)
    if([0,4,5].includes(page)&&allow(4)){
      probes=buckets.map(b=>probeSummary(b.probes))
      dbTotal=probeSummary(buckets.flatMap(b=>b.probes))
    }
  }
  const notice=scenario===7?'<div class="warning">返回结果已截断，以下仅显示部分接口样本，不能作为全局统计。</div>':''
  $('main').innerHTML=title()+(blocked||notice+[overview,endpoints,traces,logs,()=>dependency(true),()=>dependency(false),incidents,alerts][page]())
  document.querySelectorAll('.chart').forEach(draw)
  if(aria)document.querySelectorAll('[aria-label]').forEach(el=>{if(el.getAttribute('aria-label')===aria)el.focus({preventScroll:true})})
  if(focused?.matches('main .btn.solid'))$('main .btn.solid')?.focus({preventScroll:true})
}
window.onpopstate=restore
window.onresize=()=>document.querySelectorAll('.chart').forEach(draw)
window.onkeydown=e=>{if(e.key==='Escape'&&innerWidth<=960)document.body.classList.remove('fold')}
restore()

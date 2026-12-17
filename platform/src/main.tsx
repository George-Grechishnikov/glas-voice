import React,{useEffect,useRef,useState} from 'react'
import {createRoot} from 'react-dom/client'
import {PhoneCall,PhoneOff,PhoneOutgoing,Signal,Plus,ChevronDown,ArrowUpRight,History,CheckCircle2,ArrowRight,UploadCloud,AlertCircle,Radio,ChevronRight,ChevronLeft,X,Undo2,Save} from 'lucide-react'
import {Switcher,targets,type Jump} from './Switcher.tsx'
import {Overview} from './Overview.tsx'
import {dialState,blockedLine,answeredCalls} from './activity.ts'
import {LayoutGrid,Phone,ChartNoAxesColumn,FileClock,CircleHelp,Play} from 'lucide-react'
import type {State,Campaign,Config} from '../shared.ts'
import {voiceName,voiceProblem,voiceNotice} from '../shared.ts'
import {api,Dialog,err,Spin,lineStatus,pretty} from './ui.tsx'
import {Builder,type Section} from './Builder.tsx'
import Funnel from './Funnel.tsx'
import PhoneView from './Phone.tsx'
import Journal from './Journal.tsx'
import './main.css'
import './workspace.css'

const pages=[['campaigns','Кампании'],['phone','Телефония'],['results','Воронка'],['history','Журнал звонков']] as const
type Page=typeof pages[number][0]
const icons={campaigns:LayoutGrid,phone:Phone,results:ChartNoAxesColumn,history:FileClock}
type Modal='resume'|'new'|'test'|'help'|'history'|'publish'|'pick'|'discard'|'menu'|'config'|null
const pageOf=()=>pages.find(a=>location.hash.split('/')[0]==='#'+a[0])?.[0]??'campaigns'
type Destination=Section|'all'|'overview'|'import'|'contacts'|'answered'|'table'|'review'|'refusals'
const detailOf=()=>location.hash.split('/')[1]||''
const sectionOf=()=>targets.slice(0,5).find(([key])=>location.hash==='#campaigns/'+key)?.[0] as Section|undefined
const narrow=matchMedia('(max-width: 800px)')
const listen=(f:()=>void)=>{narrow.addEventListener('change',f);return ()=>narrow.removeEventListener('change',f)}
function App(){
 const [data,setData]=useState<State>()
 const [error,setError]=useState('')
 const update=useRef(0)
 async function refresh(){
  const rev=++update.current
  try{const response=await api<State>('state');if(rev===update.current){setData(response);setError('')}}catch(e){if(rev===update.current)setError(err(e))}
 }
 useEffect(()=>{void refresh()},[])
 useEffect(()=>{
  const timer=setInterval(()=>void refresh(),data?.active?1800:14000)
  return ()=>clearInterval(timer)
 },[data?.active])
 if(!data)return <div className="loader"><img src="/mark.svg" alt="Глас"/>{error||'Открываем кампании…'}{error&&<button className="btn" onClick={refresh}>Повторить</button>}</div>
 return <Workspace state={data} refresh={refresh} offline={error}/>
}
function Workspace({state:s,refresh,offline}:{state:State,refresh:()=>Promise<void>,offline:string}){
 const mobile=React.useSyncExternalStore(listen,()=>narrow.matches)
 const [panel,setPanel]=useState(sectionOf)
 const [detail,setDetail]=useState(detailOf)
 const editing=!!panel
 const [focusCall,setFocusCall]=useState(false)
 const [paused,setPaused]=useState(()=>localStorage.getItem('glas.paused')==='true')
 function pauseMotion(){localStorage.setItem('glas.paused',String(!paused));setPaused(!paused);close()}
 const [page,setPage]=useState<Page>(pageOf)
 const [compact,shrink]=useState(()=>localStorage.getItem('glas.compact')==='true')
 function toggle(){
  localStorage.setItem('glas.compact',String(!compact));shrink(!compact)
 }
 const [cid,setCid]=useState(()=>s.campaigns.find(a=>a.id===localStorage.getItem('glas.campaign'))?.id??s.campaigns[0].id)
 const [section,setSection]=useState<Section>(()=>sectionOf()||'script')
 const [modal,open]=useState<Modal>(null)
 const [selection,selectCall]=useState<{id:string,ms?:number}>({id:''})
 const [note,setNote]=useState('')
 const [issue,warn]=useState('')
 const [busy,working]=useState(false)
 const [versionList,setVersions]=useState<{number:number,published:string}[]>([])
 const [name,setName]=useState('')
 const [template,setTemplate]=useState('agro')
 const [launchMode,setLaunchMode]=useState(false)
 const [approvedVersion,setApprovedVersion]=useState(-1)

 const [consent,setConsent]=useState(false)
 const [automatic,setAutomatic]=useState(false)
 const [callRoute,setCallRoute]=useState<'standard'|'speechkit'|'yandex'>('standard')
 const [yandexConsent,setYandexConsent]=useState(false)
 const [request,setRequest]=useState('')
 const initial=s.campaigns.find(c=>c.id===cid)??s.campaigns[0]
 const [edits,setEdits]=useState<Config|null>(null)
 const [revision,setRevision]=useState('')
 const [committed,setCommitted]=useState<Campaign|null>(null)
 const c=committed?.id===initial.id&&committed.updated>initial.updated?committed:initial
 const d=edits??c.draft
 const dirty=!!edits||c.dirty
 const calls=s.calls.filter(a=>a.campaignId===c.id)
 const contacts=s.contacts.filter(a=>a.campaignId===c.id)
 const active=s.calls.find(a=>a.id===s.active)
 const {scheduled}=dialState(c,contacts,calls,s.active)
 const blocked=blockedLine(s.contacts)
 const warning=voiceProblem(c.config.phone.voice,s.phone)
 const missingVoice=!!warning
 const offerSpeechkit=!launchMode&&!automatic&&c.config.phone.voice==='omni'
 const speechkit=callRoute!=='standard', yandexOnly=callRoute==='yandex'
 const speechkitBlocked=speechkit&&(!offerSpeechkit||!s.phone.speechkitConfigured||(yandexOnly&&!s.phone.yandexDialogConfigured))
 const canStart=consent&&!speechkitBlocked&&(!yandexOnly||yandexConsent)
 const notice=voiceNotice(c.config.phone.voice)
 const voiceHint=notice&&<p role="status" className={missingVoice?'notice error':'muted'}>{warning||notice}</p>
 const draftHint=[voiceNotice(d.phone.voice),voiceProblem(d.phone.voice,s.phone)].filter(Boolean).join(' ')
 const selected=calls.find(a=>a.id===selection.id)
 function change(p:Partial<Config>){
  if(!edits)setRevision(c.updated)
  setEdits(current=>{
    const next={...(current??c.draft),...p}
    return Object.keys(next).every(key=>{const k=key as keyof Config;return next[k]===c.draft[k]||JSON.stringify(next[k])===JSON.stringify(c.draft[k])})?null:next
  })
 }
 function navigate(next:Page,sub?:Destination){
  setDetail(sub??'')
  if(next!=='history')setFocusCall(false)
  location.hash=next+(sub?'/'+sub:'');setPage(next);setPanel(sectionOf());window.scrollTo(0,0)
 }
 function show(m:Modal){warn('');open(m)}
 function close(){show(null)}
 function changeRoute(route:typeof callRoute){setCallRoute(route);setConsent(false);setYandexConsent(false)}
 function test(launch=false){setLaunchMode(launch);setApprovedVersion(c.version);changeRoute('standard');setAutomatic(false);setRequest(crypto.randomUUID());show('test');void api('phone').then(refresh).catch(()=>{})}
 async function busyAction(fn:()=>Promise<void>){
  if(busy)return
  working(true);warn('')
  try{await fn()}catch(e){warn(err(e))}finally{working(false)}
 }
 async function save(publish:boolean){
  await busyAction(async()=>{
   const submitted=edits
   const saved=await api<Campaign>('campaigns/'+c.id+'/save',{config:d,publish,updated:edits?revision:c.updated})
   setCommitted(saved);setEdits(now=>now===submitted?null:now);setRevision(saved.updated);close();setNote(publish?'Версия '+saved.version+' опубликована':'Черновик сохранён')
   await refresh()
  })
 }
 function choose(id:string){
  if(id!==c.id&&edits&&!confirm('Перейти без сохранения текущих изменений?'))return
  if(id!==c.id){setFocusCall(false);setEdits(null);setCid(id);localStorage.setItem('glas.campaign',id);selectCall({id:''});setSection('script')}
  if(page==='campaigns'&&(!editing||id!==c.id))navigate('campaigns','overview')
  close()
  return true
 }
 function setPause(value:boolean){
  void busyAction(async()=>{
    await api('campaigns/'+c.id+'/pause',{paused:value,version:value?c.version:approvedVersion})
    await refresh()
    close()
    setNote(value?'Новые попытки на паузе':'Перезвоны возобновлены')
  })
 }
 function openCall(id:string,ms?:number){selectCall({id,ms});setFocusCall(true);navigate('history')}
 async function create(){
  if(edits&&!confirm('Создать кампанию без сохранения изменений текущего черновика?'))return
  await busyAction(async()=>{
   const saved=await api<Campaign>('campaigns',{name,template,copyFrom:c.id})
   await refresh();setEdits(null);setCid(saved.id);localStorage.setItem('glas.campaign',saved.id);setSection('script')
   close();navigate('campaigns','script');setNote('Кампания создана в черновике')
  })
 }
 function newCampaign(){setName('');setTemplate('agro');show('new')}
 function versions(){setVersions([]);show('history');void busyAction(async()=>setVersions(await api('campaigns/'+c.id+'/versions')))}
 function start(){
  if(!canStart)return
  void busyAction(async()=>{
   try{
    const result=await api('campaigns/'+c.id+'/dial',{version:approvedVersion,requestId:request,consent,automatic,
     ...(speechkit?{speechkit:true,speechkitConsent:request}:{}),
     ...(yandexOnly?{yandexOnly:true,yandexConsent:request}:{})})
    close();await refresh();if(launchMode)navigate('campaigns','overview');else openCall(result.id)
   }finally{
    changeRoute('standard')
   }
  })
 }
 useEffect(()=>{const back=()=>{const route=pageOf(),sub=sectionOf()
   if(route!=='history')setFocusCall(false)
   setDetail(detailOf());setPage(route);setPanel(sub);if(sub)setSection(sub);window.scrollTo(0,0)};window.addEventListener('hashchange',back);return()=>window.removeEventListener('hashchange',back)},[])
 useEffect(()=>{if(!note)return;const t=setTimeout(()=>setNote(''),3400);return()=>clearTimeout(t)},[note])
 useEffect(()=>{
  const onKey=(e:KeyboardEvent)=>{
    if(!(e.metaKey||e.ctrlKey)||document.querySelector('dialog[open]'))return
    if(e.code==='KeyK'){e.preventDefault();show('pick')}
    if(e.code==='KeyS'&&edits){e.preventDefault();if(!busy)void save(false)}
  }
  const leave=(e:BeforeUnloadEvent)=>{if(edits){e.preventDefault();e.returnValue=true}}
  window.addEventListener('keydown',onKey);window.addEventListener('beforeunload',leave)
  return()=>{window.removeEventListener('keydown',onKey);window.removeEventListener('beforeunload',leave)}
 },[modal,edits,busy,c.updated,revision])
 const phoneText=lineStatus(s.phone)
 const action=<button className="btn call-btn" disabled={!!active} onClick={()=>test()}><PhoneOutgoing size={18}/>Тестовый звонок</button>
 const nameOnCover=(c.version?c.config.name:c.draft.name)||'Кампания'
 const goHome=()=>{close();navigate('campaigns')}
 const answeredOnly=page==='history'&&detail==='answered'
 const list=detail==='all'||(!detail&&s.campaigns.length>1)
 const picker=<button className="current-campaign" onClick={()=>show('pick')} title="Выбрать кампанию (⌘K)"><span>{nameOnCover}</span><ChevronDown size={16}/></button>
 function jump(target:Jump) {
  close()
  if(target==='phone'||target==='results'||target==='history'){navigate(target);return}
  setSection(target);navigate('campaigns',target)
 }
 const controls=<div className="savebar">
   <button className="state-text" aria-label="История версий" title="Открыть историю версий" onClick={versions}><History size={16}/>История версий</button>
 </div>
 const draftBar=dirty&&(editing||page==='phone'||edits)?<div className="draft-dock" role="region" aria-label="Действия с черновиком">
  <span className="draft-state"><i className={'dot '+(edits?'warm':'')}/>{edits?'Есть изменения':'Черновик сохранён'}</span>
  {edits&&<button className="undo" aria-label="Отменить несохранённые изменения" disabled={busy} title="Отменить изменения" onClick={()=>show('discard')}><Undo2 size={16}/></button>}
  {edits&&<button className="btn small" disabled={busy} title="Сохранить черновик (⌘S)" onClick={()=>save(false)}><Save size={15}/>Сохранить</button>}
  <button className="btn small primary" disabled={busy} onClick={()=>show('publish')}><UploadCloud size={16}/>Опубликовать</button>
 </div>:null
 const info=(modal&&issue)?<div role="alert" className="notice error"><AlertCircle size={18}/>{issue}</div>:null
 return <>
 <header className="app-rail">
  <a href="#campaigns" className="brand" onClick={goHome}><img src="/mark.svg" alt=""/>Глас</a>
  {(!mobile||page!=='campaigns'||editing)&&picker}
  <nav className="app-tabs" aria-label="Основная навигация">{pages.map(([key,title])=>{
   const Icon=icons[key]
   return <a key={key} href={'#'+key} aria-current={page===key?'page':undefined} onClick={e=>{
    if(e.ctrlKey||e.metaKey||e.shiftKey||e.altKey)return
    e.preventDefault();close();setFocusCall(false);navigate(key)
   }}><Icon size={20}/><span>{key==='history'?'Журнал':title}</span></a>
  })}</nav>
  <div className="rail-foot">
    <button className="line-indicator" onClick={()=>navigate('phone')}><i className={'dot '+(s.phone.registered&&s.phone.online?'':'off')}/>{phoneText}</button>
    <button onClick={()=>show('help')}><CircleHelp size={17}/>Как провести тест</button>
  </div>
 </header>
 <main className="workspace">
 {offline&&<div className="notice error">Сервер недоступен. Данные могут устареть.<button className="btn small" onClick={refresh}>Повторить</button></div>}
 {active&&<div className="notice active-call"><Radio size={17}/><button onClick={()=>{if(choose(active.campaignId))openCall(active.id)}}>{active.status==='answered'?'Разговор и обработка':active.status==='dialing'&&active.profile==='omni'?'Подготовка голоса «Локальный голос»':'Соединение с Linphone'} · Открыть журнал</button><button className="btn small danger" onClick={()=>busyAction(async()=>{await api('calls/'+active.id+'/stop',{});await refresh()})}><PhoneOff/>Завершить</button></div>}
 {!modal&&issue&&<div className="notice error save-error" role="alert">{issue}<button className="iconbtn" onClick={()=>warn('')}><X size={15}/></button></div>}
 {page==='campaigns'?!editing?
 <Overview list={list} all={()=>navigate('campaigns','all')} campaign={c} state={s} busy={busy} dirty={dirty} compact={compact} pausedMotion={paused}
   activate={choose} edit={()=>jump('script')} create={newCampaign} more={()=>show('menu')}
   launch={()=>test(true)} pause={()=>setPause(true)} resume={()=>{setApprovedVersion(c.version);show('resume')}}
   phone={()=>navigate('phone',contacts.length?'contacts':'import')}
   results={view=>navigate('results',view)} history={filter=>navigate('history',filter)} openCall={openCall}/>
 :<section className="editor-page">
   <div className="editing-head"><button onClick={()=>navigate('campaigns','overview')}><ChevronLeft size={17}/>К кампании</button>
    {mobile?<button onClick={()=>show('config')}>Разделы <ChevronDown size={16}/></button>:controls}</div>
   <Builder key={c.id} config={d} change={change} section={section} setSection={jump} actions={null}/>
 </section>:<section className="pagebody" key={page}>
 <div className="page-title"><h1>{page==='phone'?'Телефония':page==='results'?'Воронка':'Журнал звонков'}</h1>{page==='phone'&&(!mobile?action:<button className="round-call" aria-label="Тестовый звонок" onClick={()=>test()} disabled={!!active}><PhoneOutgoing size={18}/></button>)}</div>
 {page==='phone'&&<a href="/dialog.html" target="_blank" rel="noreferrer">Разговор через микрофон · Nexara</a>}
 {answeredOnly&&<div className="history-scope"><span>Только звонки кампании с ответом</span><button onClick={()=>navigate('history')}>Весь журнал <X size={15}/></button></div>}
 {page==='phone'?<PhoneView target={detail==='import'||detail==='contacts'?detail:undefined} campaign={c} config={d} change={change} contacts={contacts} phone={s.phone} refresh={refresh}/>:page==='results'?<Funnel key={c.id} view={detail==='table'||detail==='review'||detail==='refusals'?detail:'board'} setView={v=>navigate('results',v==='board'?undefined:v)} campaign={c} contacts={contacts} calls={calls} editStages={()=>jump('rules')} openCall={openCall} refresh={refresh}/>:<Journal refresh={refresh} contacts={contacts} key={detail+String(focusCall)} focusCall={focusCall} campaign={c} calls={answeredOnly?answeredCalls(calls):calls} selected={selected?.id||calls[0]?.id||''} at={selection.ms} select={(id,ms)=>selectCall({id,ms})}/>}
 </section>}
 {draftBar}
 </main>
 {note&&<div className="toast" role="status"><CheckCircle2 size={18}/>{note}</div>}
 {modal==='menu'&&<Dialog title="Кампания" onClose={close}>
 <div className="simple-menu">
  <div className="menu-items">
   <button onClick={()=>{close();navigate('campaigns','all')}}>Список кампаний <ChevronRight/></button>
   <button onClick={()=>show('pick')}>Быстрый переход {mobile?<ChevronRight/>:<kbd>⌘ K</kbd>}</button>
   <button onClick={newCampaign}>Новая кампания <Plus/></button>
   <button onClick={()=>show('config')}>Настройки кампании <ChevronRight/></button>
   <button onClick={versions}>История версий <span>{c.version?'Версия '+c.version:'Черновик'}</span></button>
  </div>
  <div className="menu-items">
   {page==='campaigns'&&!editing&&<button onClick={()=>{toggle();close()}}>{compact?'Показать трубку':'Скрыть трубку'}</button>}
   {page==='campaigns'&&!editing&&!compact&&<button onClick={pauseMotion}>{paused?'Включить анимацию':'Приостановить анимацию'}</button>}
   <button onClick={()=>show('help')}>Как провести тест <ArrowUpRight/></button>
  </div>
 </div>
 </Dialog>}
 {modal==='config'&&<Dialog title="Настройки кампании" onClose={close}>
 <div className="simple-menu"><div className="menu-items">{targets.slice(0,5).map(([key,title])=>
  <button onClick={()=>jump(key)} key={key}>{title}<ChevronRight/></button>)}</div></div>
 </Dialog>}
 {modal==='pick'&&<Switcher campaigns={s.campaigns} id={c.id} choose={choose} create={newCampaign} jump={jump} close={close}/>}
 {modal==='discard'&&<Dialog title="Отменить изменения?" onClose={close}>
  <p>В редактор вернётся последняя сохранённая конфигурация кампании «{c.draft.name}». Несохранённые правки во всех разделах будут потеряны.</p>
  <div className="end"><button className="btn" onClick={close}>Назад</button><button className="btn danger" onClick={()=>{setEdits(null);close();setNote('Возвращены сохранённые настройки')}}>Отменить изменения</button></div>
 </Dialog>}
 {modal==='new'&&<Dialog title="Новая кампания" onClose={close} locked={busy}>
 <label className="field"><span>Название</span><input value={name} onChange={e=>setName(e.target.value)} maxLength={100} placeholder="Введите название"/></label>
 <label className="field"><span>Начать с</span><select value={template} onChange={e=>setTemplate(e.target.value)}><option value="agro">Агро-закупки · Краткий сценарий</option><option value="empty">Чистая кампания</option><option value="copy">Копия сохранённых настроек</option></select></label>
 <p className="muted">У кампании будет отдельная очередь и история. Для запуска нужно опубликовать настройки.</p>{info}
 <button className="btn primary" disabled={busy||!name.trim()} onClick={create}>{busy?<Spin/>:<Plus/>}Создать кампанию</button></Dialog>}
 {modal==='history'&&<Dialog title="История версий" onClose={close}>
 <p className="muted">Восстановление переносит настройки в редактор. Действующая версия останется прежней до публикации.</p>
 {busy?<Spin/>:!versionList.length?<div className="empty">Опубликованных версий пока нет</div>:<div className="pick-list">{versionList.map(v=><button key={v.number} onClick={()=>{if(!edits||confirm('Заменить изменения в редакторе?'))void busyAction(async()=>{change(await api('campaigns/'+c.id+'/versions/'+v.number));close();jump('script')})}}><History size={18}/><span><b>Версия {v.number}{v.number===c.version?' · действующая':''}</b><small>{pretty(v.published)}</small></span><small>В редактор</small><ChevronRight size={16}/></button>)}</div>}{info}</Dialog>}
 {modal==='publish'&&<Dialog title="Опубликовать изменения?" onClose={close} locked={busy}>
 <p>Следующие звонки будут использовать версию {c.version+1}. Текущие разговоры сохранят прежние настройки. Автоповторы прошлой версии встанут на паузу.</p>
 {draftHint&&<p className="muted">{draftHint}</p>}
 <div className="subcard stack"><b>{d.name}</b><span>Полей — {d.fields.length} · Этапов — {d.stages.length} · Правил — {d.rules.length}</span><span>Справочников — {d.knowledge.length} · Включённых API — {d.tools.filter(t=>t.enabled).length}</span></div>{info}
 <div className="end"><button className="btn" onClick={close} disabled={busy}>Отмена</button><button className="btn primary" disabled={busy} onClick={()=>save(true)}>{busy?<Spin/>:<UploadCloud/>}Опубликовать</button></div></Dialog>}
 {modal==='resume'&&<Dialog title="Возобновить перезвоны?" onClose={close} locked={busy}>
 <p>Кампания «{c.config.name}» снова сможет звонить в Linphone по ранее разрешённому расписанию. Расходы API возобновятся при звонке. Внешние номера отключены.</p>
 {voiceHint}
 {scheduled[0]?.scheduled?<p>Ближайшая попытка · {pretty(scheduled[0].scheduled,c.config.phone.timezone)} ({c.config.phone.timezone})</p>:<p>Запланированных попыток больше нет.</p>}{info}
 <div className="end"><button className="btn" onClick={close} disabled={busy}>Отмена</button>
 <button className="btn primary" disabled={missingVoice||busy||blocked||!scheduled.length||!!offline||approvedVersion!==c.version||!c.paused} onClick={()=>setPause(false)}><Play size={16}/>Возобновить</button></div>
 </Dialog>}
 {modal==='test'&&<Dialog title={launchMode?'Запуск кампании':'Тестовый звонок'} onClose={close} locked={busy}>
 <div className="test-line" data-ready={s.phone.registered&&s.phone.online}><span className="test-icon">{s.phone.registered?<PhoneCall size={22}/>:<PhoneOff size={22}/>}</span><div><h3>Linphone · {s.phone.extension}</h3><span>{phoneText}</span></div><button className="btn small" onClick={()=>busyAction(async()=>{await api('phone');await refresh()})}>Обновить</button></div>
 {!c.version?<div className="notice">Сначала опубликуйте кампанию.</div>:<>
 <p><strong>{c.config.name} · версия {c.version}</strong><br/>{voiceName(c.config.phone.voice)} · до 3 минут · только Linphone</p>
 {voiceHint}
 {launchMode&&<p className="muted">Сейчас доступна одна внутренняя линия. Номера из CSV не набираются.</p>}
 {offerSpeechkit&&<label className="field"><span>Режим тестового звонка</span>
  <select value={callRoute} disabled={busy} onChange={e=>changeRoute(e.target.value as typeof callRoute)}>
   <option value="standard">OpenAI Realtime → Глас</option>
   <option value="speechkit" disabled={!s.phone.speechkitConfigured}>SpeechKit → OpenAI → Глас</option>
   <option value="yandex" disabled={!s.phone.speechkitConfigured||!s.phone.yandexDialogConfigured}>SpeechKit → YandexGPT → Глас</option>
  </select>
  {(!s.phone.speechkitConfigured||!s.phone.yandexDialogConfigured)&&<small>Проверьте настройку {!s.phone.speechkitConfigured?'SpeechKit':'YandexGPT'} на Mac и обновите статус.</small>}
 </label>}
 {yandexOnly?<p role="status" className="notice"><span>Яндекс получит звук собеседника для SpeechKit, текст разговора и сценарий для YandexGPT.{c.config.knowledge.length>0&&' Найденные фрагменты базы знаний также передаются YandexGPT.'} Расходуется грант Яндекс Cloud. Если он не покрывает расходы, возможны списания с платёжного аккаунта. Один звонок без повторов.</span></p>
  :speechkit&&<p role="status" className="notice">Звук собеседника передаётся в Яндекс SpeechKit, текст разговора — в OpenAI. SpeechKit расходует грант Яндекс Cloud. Когда грант исчерпан или истёк, возможны списания с платёжного аккаунта. OpenAI оплачивается по тарифу API.</p>}
 {approvedVersion!==c.version&&<p role="alert">Версия изменилась. Откройте окно запуска заново.</p>}
 {blocked&&<div role="alert" className="notice">На этой линии зафиксирован отказ. Звонок заблокирован.</div>}
 {dirty&&<div className="notice">{voiceName(c.config.phone.voice)!==voiceName(d.phone.voice)
  ?'Сейчас позвонит '+voiceName(c.config.phone.voice)+'. Чтобы использовать '+voiceName(d.phone.voice)+', опубликуйте изменения.'
  :'В звонок войдёт опубликованная версия. Сохраните и опубликуйте изменения, чтобы проверить их.'}</div>}
 {(!s.phone.registered||!s.phone.online)&&<div className="hint"><Signal size={17}/>{!s.phone.online?'Запустите локальный SIP-стенд на Mac.':'Откройте Linphone на iPhone в той же сети Wi-Fi. Подождите регистрации и нажмите «Обновить».'}</div>}
 {s.phone.online&&s.phone.registered&&!missingVoice&&!blocked&&approvedVersion===c.version&&<>
 <p className="muted">{!speechkit&&'Аудио и текст разговора обрабатываются в OpenAI по тарифу API. '}Запись и результат сохранятся на этом Mac.{yandexOnly?' OpenAI и внешние действия отключены. Запрет звонить проверим локально. Позиции и условия сверит менеджер.':c.config.tools.some(t=>t.enabled)?' Разрешены включённые внешние инструменты и передача им данных.':''}</p>
 {!speechkit&&<label className="check"><input type="checkbox" disabled={busy} checked={automatic} onChange={e=>{setAutomatic(e.target.checked);setConsent(false)}}/>Разрешить запланированные перезвоны на эту SIP-линию, всего до {c.config.phone.attempts} попыток по правилам кампании</label>}
 <label className="check"><input type="checkbox" disabled={busy||speechkitBlocked} checked={consent} onChange={e=>setConsent(e.target.checked)}/>Участник согласен на {automatic?'звонки':'один звонок'}, запись и {yandexOnly?'передачу звука и текста Яндексу':speechkit?'передачу звука Яндексу и текста OpenAI':'обработку данных'}.{!yandexOnly&&' Подтверждаю расходы API.'}</label>
 {yandexOnly&&<label className="check"><input type="checkbox" disabled={busy||speechkitBlocked} checked={yandexConsent} onChange={e=>setYandexConsent(e.target.checked)}/>Подтверждаю расходы SpeechKit и YandexGPT только на этот звонок.</label>}
 </>}
 </>}{info}
 <button className="btn primary" disabled={!canStart||missingVoice||blocked||approvedVersion!==c.version||!!offline||!s.phone.online||!s.phone.registered||s.phone.busy||!!active||busy||!c.version} onClick={start}>{busy?<Spin/>:<PhoneOutgoing/>}{automatic?'Запустить с повторами':'Позвонить один раз'}</button></Dialog>}
 {modal==='help'&&<Dialog title="Как провести тест" onClose={close}>
 {['Настройте цель, вопросы и данные, которые нужно собрать. Сохраните и опубликуйте версию.','Запустите Asterisk и оставьте Linphone открытым на iPhone в той же сети Wi-Fi. Проверьте статус на экране телефонии.','Нажмите «Тестовый звонок» и подтвердите условия. По умолчанию будет один внутренний звонок. Номера из CSV не набираются.','В журнале проверьте запись и источники. В воронке проверьте позиции и дату следующего контакта.'].map((t,i)=><div className="row help-row" key={t}><b className="stepnum">{i+1}</b><p>{t}</p></div>)}
 <button className="btn primary" onClick={()=>{close();navigate('phone')}}>Перейти к телефонии <ArrowRight/></button></Dialog>}
 </>
}
createRoot(document.getElementById('root')!).render(<App/>)

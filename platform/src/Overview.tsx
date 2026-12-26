import { draftSteps } from './campaign-directory.ts'
import { blockedNumbers, workPlan } from '../work-plan.ts'
import './campaign-overview.css'
import { CampaignDirectory, type DirectoryActions } from './CampaignDirectory.tsx'
import {CheckCircle2,ListChecks,UploadCloud,ChevronLeft,ChevronRight,Pause,Play,Plus,SlidersHorizontal,ArrowUpRight,Ellipsis,PhoneOutgoing,ArrowRight,UsersRound,ChartNoAxesColumn} from 'lucide-react'
import type {State,Campaign,Call,Config} from '../shared.ts'
import {profileName,voiceName,voiceProblem} from '../shared.ts'
import {Handset} from './Handset.tsx'
import {activity,blockedLine,cardsFor} from './activity.ts'
import {phases,pretty} from './ui.tsx'

type Props=DirectoryActions & {
 campaign:Campaign,state:State,dirty:boolean,busy:boolean,pausedMotion:boolean,compact:boolean,
 edit:()=>void,create:()=>void,more:()=>void,launch:()=>void,
 pause:()=>void,resume:()=>void,phone:()=>void,results:(view?:'table'|'review')=>void,history:(filter?:'answered')=>void,
 draft?:Config,reviewDraft?:()=>void,
 list:boolean,all:()=>void,
 openCall:(id:string)=>void
}
const plural=(n:number,s:string,f:string,m:string)=>n+' '+(n%100>=11&&n%100<=14?m:n%10===1?s:n%10>=2&&n%10<=4?f:m)
const duration=(ms:number)=>Math.floor(ms/60000)+':'+String(Math.floor(ms/1000)%60).padStart(2,'0')
function logName(a:Call){return a.company|| (a.source==='sip-lab'?profileName(a.profile):a.phone)}
function DraftOverview({ view }: { view: Props }) {
 const { campaign, activate } = view
 const config = view.draft ?? campaign.draft
 const steps = draftSteps(config)
 const published = !!campaign.version
 return <section className="draft-overview" aria-label="Подготовка к публикации">
  {!published && <div className="draft-heading">
    <div><span>Черновик</span><h2>{config.name?.trim() || 'Новая кампания'}</h2></div>
    <button onClick={view.more} aria-label="Действия с кампанией"><Ellipsis size={20}/></button>
  </div>}
  <div className="draft-progress">
   <div>{steps.length ? <ListChecks size={18}/> : <CheckCircle2 size={18}/>}
    <strong>{steps.length ? 'Осталось настроить' : published ? 'Изменения в черновике' : 'Основные настройки заполнены'}</strong>
    {!!steps.length && <b>{steps.length}</b>}
   </div>
   <button className="draft-edit" onClick={view.edit}>Студия <ArrowUpRight size={15}/></button>
  </div>
  {steps.map(step => <button key={step.area} className="draft-next" disabled={view.busy}
    onClick={() => activate(campaign.id, step.area)}>
    <strong>{step.title}</strong><span>{step.message}</span><ChevronRight size={16}/>
  </button>)}
  {!steps.length && <div className="draft-ready">
    <span>{published ? 'До публикации действует версия ' + campaign.version + '.' :
      'Публикация сохранит первую версию. Обзвон запускается отдельно.'}</span>
    <button className="btn primary" disabled={view.busy} onClick={view.reviewDraft ?? view.edit}>
      <UploadCloud size={15}/>{view.reviewDraft ? 'К публикации' : 'К настройкам'}</button>
  </div>}
 </section>
}

export function Overview(p:Props){
 const {campaign:c,state:s}=p
 // Include local edits in the list's setup checks without replacing the
 // saved source passed to the copy wizard or the published campaign.
 const listState = p.list && p.draft && p.draft !== c.draft
   ? { ...s, campaigns: s.campaigns.map(row => row.id === c.id ? { ...row, draft: p.draft!, dirty: true } : row) }
   : s
 const contacts=s.contacts.filter(a=>a.campaignId===c.id)
 const calls=s.calls.filter(a=>a.campaignId===c.id).sort((a,b)=>Date.parse(b.started)-Date.parse(a.started))
 const results=p.list?0:cardsFor(contacts,calls).filter(card=>card.result).length
 const {tried,spoken,items,label,running,live,scheduled,callCounts}=activity(c,contacts,calls,s.active)
 const t2=s.phone.transport==='t2'
 const blocked=!t2&&blockedLine(s.contacts,s.calls)
 const config=c.version?c.config:c.draft
 const voiceWarning=voiceProblem(config.phone.voice,s.phone)
 const localOnly=contacts.every(p=>p.phone==='sip:labuser')
 const anyScheduled=!t2&&scheduled.length>0
 const tasks=p.list?[]:workPlan(c,contacts,calls,blockedNumbers(s.contacts,s.calls),Date.now())
   .filter(item=>item.owner==='manager')
 const regular=calls.filter(a=>a.source==='platform')
 const recent=callCounts||!regular.length?calls:regular
 const desc=contacts.length?tried+' из '+contacts.length:'Нет контактов'
 const runningHere=!t2&&running&&!c.paused
 const launchLabel=runningHere?'Пауза':!c.version?'Настроить':live?.analysisProgress?'Идёт анализ':c.paused&&anyScheduled?'Продолжить':live?'Идёт звонок':t2?'Тестовый звонок':tried?'Новый запуск':'Запустить'
 return <section className="overview">
  <div className="page-title"><h1>Кампании</h1>
   <button className="btn primary create-campaign" onClick={p.create}><Plus/><span>Создать<span className="full-label"> кампанию</span></span></button>
  </div>
  {p.list?<CampaignDirectory state={listState} activate={p.activate} duplicate={p.duplicate}/>:<>
  {s.campaigns.length>1&&<button className="back-to-list" onClick={p.all}><ChevronLeft size={16}/>Все кампании</button>}
  {!c.version?<DraftOverview view={p}/>:<section key={c.id} className={'current-project'+(p.compact?' plain-project':'')} aria-label={config.name}>
   <div className="project-info">
    <div className="project-status"><i data-mode={c.paused?'paused':(running||live)?'running':'idle'}/>{label}{p.dirty&&!!c.version&&<span>Есть черновик</span>}</div>
    <h2>{config.name||'Новая кампания'}</h2>
    <p>{config.manager&&config.manager+' · '}{voiceName(config.phone.voice)}</p>
   </div>
   {!p.compact&&<Handset paused={p.pausedMotion}/>}
   <button className="context-more" onClick={p.more} aria-label="Действия с кампанией"><Ellipsis size={21}/></button>
   <div className="project-actions">
    <button className={'btn call-btn'+(runningHere?' stop-next':'')} disabled={p.busy||!!c.version&&!runningHere&&(!!s.active||blocked)} onClick={runningHere?p.pause:!c.version?p.edit:c.paused&&anyScheduled?p.resume:p.launch}>
     {runningHere?<Pause size={16} fill="currentColor"/>:!c.version?<ArrowRight/>:<Play size={16} fill="currentColor"/>}{launchLabel}</button>
    {c.version>0&&<button className="btn configure" onClick={p.edit}><SlidersHorizontal size={16}/>Студия</button>}
   </div>
   <div className="project-stats">
    {callCounts?<button onClick={()=>p.history()}><span>Звонки</span><strong>{callCounts.total}</strong></button>
    :<button onClick={p.phone} title="Контакты хотя бы с одной попыткой звонка"><span>Охват</span><strong>{contacts.length?<>{tried}<small> из {contacts.length}</small></>:'0'}</strong>
    {contacts.length>0?<progress max={contacts.length} value={tried} aria-label={desc}/>:<small>Нет контактов</small>}</button>}
    <button onClick={()=>p.history('answered')} title={callCounts?'Звонки с ответом':'Ответившие контакты'}>
     <span>{callCounts?'С ответом':'Ответили'}</span><strong>{callCounts?.answered??spoken}</strong>
    </button>
    <button onClick={()=>p.results('table')}><span>Позиции</span><strong>{items}</strong></button>

   </div>
   {live&&c.paused?<p className="project-caption">{live.analysisProgress?'Идёт анализ звонка.':'Разговор продолжается.'} Новые попытки на паузе.</p>:
   blocked?<p className="project-caption">На внутренней линии зафиксирован отказ. Дозвон запрещён.</p>:
   voiceWarning&&anyScheduled&&!c.paused&&!live?<p className="project-caption">{voiceWarning}</p>:
   anyScheduled?<p className="project-caption">{c.paused?'На паузе':Date.parse(scheduled[0].scheduled!)<=Date.now()?'Ожидает линии и рабочего окна с':'Следующая попытка'} · {pretty(scheduled[0].scheduled!,config.phone.timezone)}</p>:
   t2?<p className="project-caption">Т2 · только один разрешённый номер, без повторов.</p>:
   contacts.length>0&&<p className="project-caption">{localOnly?'Учтена только внутренняя SIP-линия.':'Набор внешних номеров отключён.'}</p>}
  </section>}
  {tasks.length>0&&<button className="overview-task" data-urgent={tasks[0].priority<=1}
    onClick={()=>p.activate(c.id,'tasks')}>
    <ListChecks size={17}/><span><strong>Задачи менеджера · {tasks.length}</strong>
    <small>{tasks[0].reason}</small></span><ChevronRight size={17}/>
  </button>}
  {!!c.version&&p.dirty&&<DraftOverview view={p}/>}
  <div className="overview-links">
   <button onClick={p.phone}><UsersRound/><span>{contacts.length?'Очередь контактов':'Добавить контакты'}</span>{contacts.length?<small>{plural(contacts.length,'контакт','контакта','контактов')}</small>:<small className="overview-import">XLSX, CSV</small>}<ChevronRight/></button>
   {(c.version>0||calls.length>0)&&<button onClick={()=>p.results(results?'review':undefined)}><ChartNoAxesColumn/><span>Результаты CRM</span>{results>0&&<small>Разборы · {results}</small>}<ChevronRight/></button>}
  </div>
  {calls.length>0&&<section className="recent-calls">
    <div><h2>{!regular.length?'Проверки связи':'Последние звонки'}</h2><button onClick={()=>p.history()}>Весь журнал <ArrowUpRight size={15}/></button></div>
    {recent.slice(0,3).map(a=><button className="recent-entry" key={a.id} onClick={()=>p.openCall(a.id)}>
      <PhoneOutgoing size={16}/><b>{logName(a)||'Без названия'}</b><span>{a.source==='sip-lab'?'SIP-стенд':a.analysisProgress?'Идёт анализ':phases[a.status]}</span><time>{pretty(a.started,config.phone.timezone)}</time><span>{a.durationMs?duration(a.durationMs):'—'}</span><ChevronRight size={16}/>
    </button>)}
  </section>}
  </>}
 </section>
}

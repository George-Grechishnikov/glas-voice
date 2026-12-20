import {useState} from 'react'
import {ChevronLeft,ChevronRight,Pause,Play,Plus,SlidersHorizontal,ArrowUpRight,Search,Ellipsis,PhoneOutgoing,ArrowRight,UsersRound,ChartNoAxesColumn} from 'lucide-react'
import type {State,Campaign,Call} from '../shared.ts'
import {profileName,voiceName,voiceProblem} from '../shared.ts'
import {Handset} from './Handset.tsx'
import {activity,blockedLine} from './activity.ts'
import {phases,pretty} from './ui.tsx'

type Props={
 campaign:Campaign,state:State,dirty:boolean,busy:boolean,pausedMotion:boolean,compact:boolean,
 activate:(id:string)=>void,edit:()=>void,create:()=>void,more:()=>void,launch:()=>void,
 pause:()=>void,resume:()=>void,phone:()=>void,results:(view?:'table'|'review')=>void,history:(filter?:'answered')=>void,
 list:boolean,all:()=>void,
 openCall:(id:string)=>void
}
const plural=(n:number,s:string,f:string,m:string)=>n+' '+(n%100>=11&&n%100<=14?m:n%10===1?s:n%10>=2&&n%10<=4?f:m)
const duration=(ms:number)=>Math.floor(ms/60000)+':'+String(Math.floor(ms/1000)%60).padStart(2,'0')
function logName(a:Call){return a.company|| (a.source==='sip-lab'?profileName(a.profile):a.phone)}
export function Overview(p:Props){
 const {campaign:c,state:s}=p
 const [query,filter]=useState('')
 const available=s.campaigns.filter(x=>[x.draft.name,x.draft.manager,x.config.name].join(' ').toLowerCase().includes(query.trim().toLowerCase()))
 const buckets=(p.list?Map.groupBy(s.contacts,a=>a.campaignId):null)
 const callBuckets=(p.list?Map.groupBy(s.calls,a=>a.campaignId):null)
 const forCampaign=(id:string)=>buckets?buckets.get(id)??[]:s.contacts.filter(a=>a.campaignId===id)
 const logs=(id:string)=>callBuckets?callBuckets.get(id)??[]:s.calls.filter(a=>a.campaignId===id)
 const contacts=forCampaign(c.id),calls=logs(c.id)
 const {review,tried,spoken,items,label,running,live,scheduled}=activity(c,contacts,calls,s.active)
 const t2=s.phone.transport==='t2'
 const blocked=!t2&&blockedLine(s.contacts,s.calls)
 const config=c.version?c.config:c.draft
 const voiceWarning=voiceProblem(config.phone.voice,s.phone)
 const localOnly=contacts.every(p=>p.phone==='sip:labuser')
 const anyScheduled=!t2&&scheduled.length>0
 const regular=calls.filter(a=>a.source==='platform')
 const recent=regular.length?regular:calls
 const desc=contacts.length?tried+' из '+contacts.length:'Нет контактов'
 const runningHere=!t2&&running&&!c.paused
 const launchLabel=runningHere?'Пауза':!c.version?'Настроить':live?.analysisProgress?'Идёт анализ':c.paused&&anyScheduled?'Продолжить':live?'Идёт звонок':t2?'Тестовый звонок':tried?'Новый запуск':'Запустить'
 return <section className="overview">
  <div className="page-title"><h1>Кампании</h1>
   <button className="btn primary create-campaign" onClick={p.create}><Plus/><span>Создать<span className="full-label"> кампанию</span></span></button>
  </div>
  {p.list?<div className="campaign-list">
   {s.campaigns.length>4&&<label className="find-campaign"><Search size={16}/><input type="search" aria-label="Поиск кампании" placeholder="Найти кампанию" value={query} onChange={e=>filter(e.target.value)}/></label>}
   <div className="project-row row-legend" aria-hidden="true"><span>Кампания</span><span>Статус</span><span>Охват</span><span>Ответили</span><span>Позиции</span></div>
   {available.map(x=>{
     const people=forCampaign(x.id)
     const stats=x.id===c.id?{tried,spoken,items,label,running,live}:activity(x,people,logs(x.id),s.active)
     const display=x.version?x.config:x.draft
     return <button key={x.id} className="project-row" onClick={()=>p.activate(x.id)}>
      <b>{display.name||'Без названия'}</b>
      <span className="project-status"><i data-mode={x.paused?'paused':stats.running||stats.live?'running':'idle'}/>{stats.label}</span>
      <span><small>Охват </small>{people.length?stats.tried+' из '+people.length:'Нет контактов'}</span>
      <span><small>Ответили </small>{stats.spoken}</span><span><small>Позиции </small>{stats.items}</span>
      <ChevronRight size={17}/>
     </button>
   })}
   {!available.length&&<p className="muted">Кампания не найдена</p>}
  </div>:<>
  {s.campaigns.length>1&&<button className="back-to-list" onClick={p.all}><ChevronLeft size={16}/>Все кампании</button>}
  <section key={c.id} className={'current-project'+(p.compact?' plain-project':'')} aria-label={config.name}>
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
    {c.version>0&&<button className="btn configure" onClick={p.edit}><SlidersHorizontal size={16}/>Настроить</button>}
   </div>
   <div className="project-stats">
    <button onClick={p.phone} title="Контакты хотя бы с одной попыткой звонка"><span>Охват</span><strong>{contacts.length?<>{tried}<small> из {contacts.length}</small></>:'0'}</strong>
    {contacts.length>0?<progress max={contacts.length} value={tried} aria-label={desc}/>:<small>Нет контактов</small>}</button>
    <button onClick={()=>p.history('answered')}><span>Ответили</span><strong>{spoken}</strong></button>
    <button onClick={()=>p.results('table')}><span>Позиции</span><strong>{items}</strong></button>

   </div>
   {live&&c.paused?<p className="project-caption">{live.analysisProgress?'Идёт анализ звонка.':'Разговор продолжается.'} Новые попытки на паузе.</p>:
   blocked?<p className="project-caption">На внутренней линии зафиксирован отказ. Дозвон запрещён.</p>:
   voiceWarning&&anyScheduled&&!c.paused&&!live?<p className="project-caption">{voiceWarning}</p>:
   anyScheduled?<p className="project-caption">{c.paused?'На паузе':Date.parse(scheduled[0].scheduled!)<=Date.now()?'Ожидает линии и рабочего окна с':'Следующая попытка'} · {pretty(scheduled[0].scheduled!,config.phone.timezone)}</p>:
   t2?<p className="project-caption">Т2 · только один разрешённый номер, без повторов.</p>:
   contacts.length>0&&<p className="project-caption">{localOnly?'Учтена только внутренняя SIP-линия.':'Набор внешних номеров отключён.'}</p>}
  </section>
  <div className="overview-links">
   <button onClick={p.phone}><UsersRound/><span>{contacts.length?'Очередь контактов':'Добавить контакты'}</span>{contacts.length?<small>{plural(contacts.length,'контакт','контакта','контактов')}</small>:<small>XLSX, CSV</small>}<ChevronRight/></button>
   <button onClick={()=>p.results(review?'review':undefined)}><ChartNoAxesColumn/><span>Результаты</span>{review>0&&<small>На проверку · {review}</small>}<ChevronRight/></button>
  </div>
  {calls.length>0&&<section className="recent-calls">
    <div><h2>{!regular.length?'Проверки связи':'Последние звонки'}</h2><button onClick={()=>p.history()}>Весь журнал <ArrowUpRight size={15}/></button></div>
    {recent.slice(0,3).map(a=><button className="recent-entry" key={a.id} onClick={()=>p.openCall(a.id)}>
      <PhoneOutgoing size={16}/><b>{logName(a)}</b><span>{a.source==='sip-lab'?'SIP-стенд':a.analysisProgress?'Идёт анализ':phases[a.status]}</span><time>{pretty(a.started,config.phone.timezone)}</time><span>{a.durationMs?duration(a.durationMs):phases[a.status]}</span><ChevronRight size={16}/>
    </button>)}
  </section>}
  </>}
 </section>
}

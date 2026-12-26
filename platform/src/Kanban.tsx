import {useEffect,useRef,useState,type DragEvent} from 'react'
import {ArrowUpRight,CalendarClock,ChevronDown,ChevronLeft,ChevronRight,GripVertical,Headphones,SquarePen,PhoneOff,ListOrdered} from 'lucide-react'
import type {Campaign,Contact,PhoneStatus} from '../shared.ts'
import {type Card,manualStage,stageId,needsReview} from './activity.ts'
import {stepLabel} from './position-export.ts'
import {positionTitle} from './position-data.ts'
import {offerSummary} from './offer-summary.ts'
import {queueState} from './queue.ts'
import {pretty,phases} from './ui.tsx'
import {ContactPlan} from './ContactPlan.tsx'
import {ManagerNote} from './ManagerNote.tsx'
import './kanban.css'

type Props={
 campaign:Campaign, cards:Card[], contacts:Contact[], phone:PhoneStatus, bans:ReadonlySet<string>,
 openCall:(id:string,ms?:number)=>void, editStages:()=>void, refresh:()=>void,
 focusId?:string, searching:boolean
}
type Selection={p:Contact,move?:{to:string|null}}
// Return to the same lane after checking a recording. A contact link
// takes precedence over the lane previously selected for this campaign.
const previousLane=new Map<string,string>()
const laneKey=(id:string|null)=>id??''
export function Kanban({campaign,cards,contacts,phone,bans,openCall,editStages,refresh,focusId,searching}:Props){
 const {stages,phone:settings}=campaign.config
 const [filter,setFilter]=useState<string|undefined>(()=>focusId?undefined:previousLane.get(campaign.id))
 function select(id:string){
   previousLane.set(campaign.id,id)
   setFilter(id)
 }
 const [hideEmpty,setHideEmpty]=useState(!contacts.length)
 const [edit,setEdit]=useState<Selection>()
 const [message,tell]=useState('')
 const [drag,dragging]=useState<Card>()
 const [over,setOver]=useState<string>()
 const board=useRef<HTMLDivElement>(null)
 const empty=cards.length===0
 const groups=new Map<string,Card[]>(stages.map(s=>[s.id,[]]))
 for(const card of cards){
   const key=laneKey(stageId(card.contact,card.result))
   const column=groups.has(key)?key:''
   if(!groups.has(column))groups.set(column,[])
   groups.get(column)!.push(card)
 }
 const lanes=stages.map(s=>({...s,group:groups.get(s.id)!}))
 if(groups.has(''))lanes.push({id:'',label:'Без этапа',description:'Нужно уточнить результат разговора.',group:groups.get('')!})
 const populated=lanes.filter(l=>l.group.length)
 const vacant=lanes.filter(l=>!l.group.length)
 const compact=hideEmpty&&!empty
 const displayed=compact?populated:lanes
 const choices=compact||searching?populated:[...populated,...vacant]
 const focused=lanes.find(l=>l.group.some(k=>k.contact?.id===focusId&&focusId))
 const current=choices.find(l=>l.id===filter)??focused??choices[0]
 const shift=(by:number)=>select(choices[(choices.indexOf(current)+by+choices.length)%choices.length].id)
 const scheduled=contacts.filter(p=>p.scheduled&&!bans.has(p.phone))
 const laneLayout=displayed.map(l=>l.group.length?'1':'0').join('')
 const [edges,setEdges]=useState({left:false,right:false})
 useEffect(()=>{
   const root=board.current
   if(!root)return
   const measure=()=>{
     const left=root.scrollLeft>1
     const right=root.scrollLeft+root.clientWidth<root.scrollWidth-1
     setEdges(prev=>prev.left===left&&prev.right===right?prev:{left,right})
   }
   const observer=new ResizeObserver(measure)
   observer.observe(root)
   root.addEventListener('scroll',measure)
   measure()
   return ()=>{observer.disconnect();root.removeEventListener('scroll',measure)}
 },[empty,compact,searching,laneLayout])
 function pan(by:number){
   const root=board.current
   if(!root)return
   const left=Math.max(180,Math.floor(root.clientWidth*.7))*by
   root.scrollBy({left,behavior:matchMedia('(prefers-reduced-motion: reduce)').matches?'instant':'smooth'})
 }
 const armed=scheduled.filter(p=>queueState(campaign,p,false,phone).mode==='waiting')
 const first=populated[0]?.id
 useEffect(()=>{
  if(!message)return
  const t=setTimeout(()=>tell(''),4500)
  return ()=>clearTimeout(t)
 },[message])
 useEffect(()=>{
   // Do not steal focus on the periodic background state refresh.
   const root=board.current
   const target=focusId&&root?.querySelector<HTMLElement>('[data-focus="true"]')
   const column=target||root?.querySelector<HTMLElement>('[data-filled="true"]')
   if(!root||!column)return
   if(target)target.scrollIntoView({block:'center',inline:'nearest'})
   else if(column.getBoundingClientRect().right>root.getBoundingClientRect().right)
     root.scrollLeft=Math.max(0,column.offsetLeft-(root.clientWidth-column.offsetWidth)/2)
 },[first,focusId,compact])
 function cancelDrag(){dragging(undefined);setOver(undefined)}
 function overLane(e:DragEvent,id:string){
   if(!drag||laneKey(stageId(drag.contact,drag.result))===id)return
   e.preventDefault()
   e.dataTransfer.dropEffect='move'
   setOver(id)
   const root=board.current
   if(root){
     const bounds=root.getBoundingClientRect()
     if(e.clientX>bounds.right-40)root.scrollLeft+=28
     else if(e.clientX<bounds.left+40)root.scrollLeft-=28
   }
 }
 function drop(e:DragEvent,id:string){
   e.preventDefault()
   if(drag?.contact&&e.dataTransfer.getData('application/x-glas-card')===drag.key&&
      laneKey(stageId(drag.contact,drag.result))!==id){
     setEdit({p:drag.contact,move:{to:id||null}})
   }
   cancelDrag()
 }
 function cardView(c:Card){
   const p=c.contact
   const r=c.result
   const blocked=bans.has(c.phone)||!!r&&r.refusal!=='active'
   const analysis=c.attempt?.analysisProgress
   const active=!!analysis||p?.status==='dialing'||p?.status==='ringing'
   const writable=!!p&&!blocked&&!active&&!!campaign.version
   const status=p?.status??c.call?.status
   const plan=p?queueState(campaign,p,blocked,phone):undefined
   const when=p?.scheduled
   const request=r?.callbackAt
   const review=needsReview(c)
   const manual=manualStage(p)
   const schema=c.call?.schema?.fields??campaign.config.fields
   const terms=r?offerSummary(r,schema):[]
   const names=r?.items.map(i=>positionTitle(i,schema)).filter(Boolean).join(', ')
   const reviewDetails=review&&!blocked&&r?.action==='manager_review'&&r.reason
   const quote=(it:typeof terms[number])=>{
     const ms=it.price?.ms
     const price=it.price?.provisional?'Сверить цену':it.price?.text
     const call=c.call
     return <div className="kb-quote" key={it.id}>
       <span>{it.name}{it.weight&&!it.weight.provisional?' · '+it.weight.text:''}</span>
       {price&&(call&&ms!=null?<button type="button" onClick={()=>openCall(call.id,ms)}
         aria-label={'К цене · '+it.name+' · '+price} data-check={it.price?.provisional}><Headphones size={13}/>{price}</button>:<span>{price}</span>)}
       {it.tax&&!it.tax.provisional&&<small>{it.tax.text}</small>}
     </div>
   }
   const action=blocked?'Набор запрещён':analysis?'Идёт анализ':active?'Идёт вызов':
    plan?.mode==='waiting'?(p?.retryJob?'Повтор':plan.label):review?'На проверку':stepLabel(c)
   return <article className="fn-card kb-card" key={c.key} data-focus={!!focusId&&p?.id===focusId}
      data-moving={drag?.key===c.key} draggable={writable}
      onDragStart={e=>{
        if(!writable){e.preventDefault();return}
        e.dataTransfer.effectAllowed='move'
        e.dataTransfer.setData('application/x-glas-card',c.key)
        dragging(c)
      }} onDragEnd={cancelDrag}>
      <div className="kb-person">
        <div className="fn-id"><strong>{c.company||c.phone||'Без названия'}</strong>
         {c.company&&c.phone&&<span>{c.phone}</span>}</div>
        {writable&&<GripVertical size={16} aria-hidden="true"/>}
      </div>
      <div className="kb-meta">{analysis?'Разговор завершён':status&&phases[status]}{p&&<span>Попыток {p.attempts}/{settings.attempts}</span>}</div>
      {p&&<ManagerNote key={p.id} contact={p} refresh={refresh}/>}
      {!!r?.items.length&&<div className="kb-lots"><b>Позиций · {r.items.length}</b>
        {terms.length?<>
          {terms.slice(0,3).map(quote)}
          {terms.length>3&&<details><summary>Ещё позиций · {terms.length-3}</summary>{terms.slice(3).map(quote)}</details>}
        </>:names&&<span>{names}</span>}
      </div>}
      <div className="kb-plan" data-status={blocked?'blocked':plan?.mode} data-review={review&&!blocked&&!analysis&&!active}>
       <div className="kb-state"><strong>{blocked&&<PhoneOff size={13}/>}{action}</strong></div>
       {analysis&&r&&<span>Показаны данные до анализа</span>}
       {manual&&<span>Этап выбрал менеджер</span>}
       {when&&!blocked&&<time dateTime={when}>{plan?.mode==='paused'?'План на паузе · ':''}{pretty(when,settings.timezone)}</time>}
       {plan?.reason&&<span>{plan.reason}</span>}
       {p&&!plan?.reason&&!when&&!blocked&&!active&&<span>{p?.status==='queued'?'Ожидает запуска':'Перезвон не назначен'}</span>}
       {review&&plan?.mode==='waiting'&&<span>Условия на проверке</span>}
       {reviewDetails&&<details className="kb-why">
         <summary>Что проверить <ChevronDown size={14}/></summary><p>{reviewDetails}</p>
       </details>}
       {request&&request!==when&&!blocked&&<span>Просьба · {pretty(request,settings.timezone)}</span>}
      </div>
      {writable&&<div className="kb-actions">
        <button type="button" className="kb-schedule"
         aria-label={(when?'Изменить время перезвона':'Назначить перезвон')+' · '+(c.company||c.phone)} onClick={()=>setEdit({p})}><CalendarClock size={15}/>{when?'Время':'Перезвон'}</button>
        <button type="button" className="kb-change" onClick={()=>setEdit({p,move:{to:stageId(p,r)}})}
         aria-label={'Изменить этап · '+(c.company||c.phone)} title="Изменить этап"><SquarePen size={15}/>Этап</button>
      </div>}
      <div className="kb-links">
        {c.call&&<button className="fn-link" onClick={()=>openCall(c.call!.id,manual?undefined:r?.evidence?.stage?.ms)}>К разговору <ArrowUpRight size={13}/></button>}
        {c.attempt&&c.attempt.id!==c.call?.id&&<button className="fn-link" onClick={()=>openCall(c.attempt!.id)}>К попытке <ArrowUpRight size={13}/></button>}
        {p&&<a href={'#phone/contacts/'+p.id}>В очередь <ArrowUpRight size={13}/></a>}
      </div>
    </article>
 }
 return <>
   <div className="kb-top">
     <a href="#phone/contacts"><ListOrdered size={16}/>Очередь <b>{contacts.length}</b>
       <span>К набору · {armed.length}</span><ArrowUpRight size={14}/></a>
     <div>
       {(edges.left||edges.right)&&!empty&&<div className="kb-pan">
         <button type="button" aria-label="Прокрутить этапы влево" disabled={!edges.left} onClick={()=>pan(-1)}><ChevronLeft size={17}/></button>
         <button type="button" aria-label="Прокрутить этапы вправо" disabled={!edges.right} onClick={()=>pan(1)}><ChevronRight size={17}/></button>
       </div>}
       {!!vacant.length&&!empty&&<button type="button" className="kb-toggle" data-searching={searching} aria-pressed={hideEmpty}
         onClick={()=>setHideEmpty(!hideEmpty)}>{hideEmpty?'Показать':'Скрыть'} пустые этапы · {vacant.length}</button>}
       <button className="journal-link" onClick={editStages}>Настроить этапы <ArrowUpRight size={15}/></button>
     </div>
   </div>
   {message&&<div className="kb-message" role="status">{message}</div>}
   {!empty&&current&&<div className="kb-picker">
     <button aria-label="Предыдущий этап" disabled={choices.length<2} onClick={()=>shift(-1)}><ChevronLeft size={17}/></button>
     <label><span aria-hidden="true">{current.label}</span><b aria-hidden="true">{current.group.length}</b>
       <select aria-label="Этап канбана" value={current.id} onChange={e=>select(e.target.value)}>
       {choices.map(l=><option key={l.id} value={l.id}>{l.label} · {l.group.length}</option>)}
     </select><ChevronDown size={16}/></label>
     <button aria-label="Следующий этап" disabled={choices.length<2} onClick={()=>shift(1)}><ChevronRight size={17}/></button>
   </div>}
   {empty&&<p className="kb-help" role="status">{searching?'По вашему запросу ничего не найдено.':!campaign.version?'Опубликуйте настройки кампании.':'После первого звонка здесь появится карточка контакта.'}</p>}
   {(!searching||!empty)&&<div ref={board} className="fn-board kb-board" data-empty={empty}
     role="region" aria-label="Этапы воронки" tabIndex={0} style={{gridTemplateColumns:displayed.map(l=>l.group.length?'minmax(240px,1.35fr)':'minmax(156px,1fr)').join(' ')}}>
     {displayed.map(l=><section className="fn-column" key={l.id} data-stage={l.id} data-selected={current===l}
       data-filled={!!l.group.length} data-over={over===l.id} onDragOver={e=>overLane(e,l.id)} onDrop={e=>drop(e,l.id)}
       onDragLeave={e=>{if(!(e.relatedTarget instanceof Node&&e.currentTarget.contains(e.relatedTarget))&&over===l.id)setOver(undefined)}}>
       <h3 title={l.description}><span>{l.label}</span><b>{l.group.length}</b></h3>
       {l.group.length?l.group.map(cardView):<div className="kb-empty">
         {drag?'Перенести сюда':l.description||'Нет контактов'}
       </div>}
     </section>)}
   </div>}
   {edit&&<ContactPlan initial={edit.p} live={contacts.find(p=>p.id===edit.p.id)} move={edit.move}
     blocked={bans.has(edit.p.phone)} campaign={campaign} phone={phone}
     onClose={()=>setEdit(undefined)} onSaved={(message,updated)=>{
        setEdit(undefined);tell(message);select(laneKey(stageId(updated)));refresh()
     }}/>}
 </>
}

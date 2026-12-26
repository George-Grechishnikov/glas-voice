import {useEffect,useMemo,useRef,useState,type DragEvent} from 'react'
import { ArrowUpRight, ChevronDown, ChevronLeft, ChevronRight, Columns3, ListOrdered, Rows3, Settings2 } from 'lucide-react'
import { preference, setPreference } from './preferences.ts'
import { boardOutcome, outcomes } from './board-lanes.ts'
import { BoardCard } from './BoardCard.tsx'
import type {Campaign,Contact,PhoneStatus} from '../shared.ts'
import {type Card,stageId} from './activity.ts'
import {queueState} from './queue.ts'
import {ContactPlan} from './ContactPlan.tsx'
import './kanban.css'

type Props={
 campaign:Campaign, cards:Card[], contacts:Contact[], phone:PhoneStatus, bans:ReadonlySet<string>,
 openCall:(id:string,ms?:number)=>void, inspect:(key:string)=>void, contactsPage:()=>void, editStages:()=>void, refresh:()=>void,
 focusId?:string, searching:boolean
}
export type Selection={p:Contact,move?:{to:string|null}}
// Return to the same lane after checking a recording. A contact link
// takes precedence over the lane previously selected for this campaign.
const previousLane=new Map<string,string>()
// The mobile list is one lane at a time. Restore the exact card after a
// detour into review or the journal, even for archive entries without contacts.
const returnCard=new Map<string,{key:string,action:string}>()
const laneKey=(id:string|null)=>id??''
export function Kanban({campaign,cards,contacts,phone,bans,openCall,inspect,contactsPage,editStages,refresh,focusId,searching}:Props){
 const {stages}=campaign.config
 const archive=false
 const [groupBy, setGroupBy] = useState(() => preference('crm.groupBy') === 'stage' ? 'stage' : 'outcome')
 const byStage = groupBy === 'stage' || !cards.length
 const laneScope = campaign.id + '/' + groupBy
 function group(mode: 'stage' | 'outcome') {
   setResume(undefined)
   setGroupBy(mode)
   setPreference('crm.groupBy',mode)
   setFilter(previousLane.get(campaign.id + '/' + mode))
   board.current?.scrollTo({left:0})
 }
 const [filter,setFilter]=useState<string|undefined>(()=>focusId||returnCard.has(campaign.id)?undefined:previousLane.get(laneScope))
 function select(id:string){
   previousLane.set(laneScope,id)
   setFilter(id)
 }
 const [resume,setResume]=useState(()=>returnCard.get(campaign.id))
 const [hideEmpty,setHideEmpty]=useState(true)
 const [edit,setEdit]=useState<Selection>()
 const [message,tell]=useState('')
 const [drag,dragging]=useState<Card>()
 const [over,setOver]=useState<string>()
 const board=useRef<HTMLDivElement>(null)
 const empty=cards.length===0
 const lanes = useMemo(() => {
   const definitions = byStage ? stages : outcomes
   const columns = new Map<string,Card[]>(definitions.map(s => [s.id,[]]))
   for (const card of cards) {
     const p = card.contact
     const blocked = bans.has(card.phone)
     const key = byStage ? laneKey(stageId(p,card.result)) :
       boardOutcome(card, p && queueState(campaign,p,blocked,phone), blocked)
     const lane = columns.get(key) ?? unassigned()
     lane.push(card)
   }
   function unassigned() {
     if (!columns.has('')) columns.set('',[])
     return columns.get('')!
   }
   const result = definitions.map(s => ({id:s.id as string, label:s.label, description:s.description, group:columns.get(s.id)!}))
   if (columns.has('')) result.push({id:'', label:'Без этапа', description:'Этап ещё не определён.', group:columns.get('')!})
   return result
 },[cards,byStage,stages,bans,campaign,phone])
 const populated=lanes.filter(l=>l.group.length)
 const vacant=lanes.filter(l=>!l.group.length)
 const compact=(!byStage||hideEmpty)&&!empty
 const displayed=compact?populated:lanes
 const choices=compact||searching?populated:lanes
 const focused=lanes.find(l=>l.group.some(k=>focusId?k.contact?.id===focusId:k.key===resume?.key))
 const current=choices.find(l=>l.id===filter)??focused??populated[0]??choices[0]
 const shift=(by:number)=>select(choices[(choices.indexOf(current)+by+choices.length)%choices.length].id)
 const scheduled=contacts.filter(p=>p.scheduled&&!bans.has(p.phone))
 const laneLayout=displayed.map(l=>l.group.length?'1':'0').join('')
 const [edges,setEdges]=useState({left:false,right:false})
 function remember(card:Card,action:string){
   const currentLane=lanes.find(l=>l.group.includes(card))
   if(currentLane)previousLane.set(laneScope,currentLane.id)
   returnCard.set(campaign.id,{key:card.key,action})
 }
 useEffect(()=>{returnCard.delete(campaign.id)},[campaign.id])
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
   const target=root?.querySelector<HTMLElement>('[data-focus="true"]')
   const column=target||root?.querySelector<HTMLElement>('[data-filled="true"]')
   if(!root||!column)return
   if(target){
     const frame=requestAnimationFrame(()=>{
       const action=resume&&target.querySelector<HTMLElement>('.'+resume.action)
       action?.focus({preventScroll:true})
       target.scrollIntoView({block:'center',inline:'nearest'})
     })
     return ()=>cancelAnimationFrame(frame)
   }
   else if(column.getBoundingClientRect().right>root.getBoundingClientRect().right)
     root.scrollLeft=Math.max(0,column.offsetLeft-(root.clientWidth-column.offsetWidth)/2)
 },[first,focusId,resume])
 function cancelDrag(){dragging(undefined);setOver(undefined)}
 function overLane(e:DragEvent,id:string){
   if(!byStage||!drag||laneKey(stageId(drag.contact,drag.result))===id)return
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
   if(byStage&&drag?.contact&&e.dataTransfer.getData('application/x-glas-card')===drag.key&&
      laneKey(stageId(drag.contact,drag.result))!==id){
     setEdit({p:drag.contact,move:{to:id||null}})
   }
   cancelDrag()
 }
 return <>
   {(!empty||!archive)&&<div className="kb-top">
     {!empty&&<section className="kb-switch" aria-label="Группировка канбана">
       <button type="button" aria-pressed={!byStage} onClick={()=>group('outcome')}><Rows3 size={15}/>По результатам</button>
       <button type="button" aria-pressed={byStage} onClick={()=>group('stage')}><Columns3 size={15}/>По этапам</button>
     </section>}
     <div>
       {!archive&&<button type="button" className="kb-queue" onClick={contactsPage}><ListOrdered size={16}/>Очередь <b>{contacts.length}</b>
         <span>К набору · {armed.length}</span><ArrowUpRight size={14}/></button>}
       {byStage&&!!vacant.length&&!empty&&<button type="button" className="kb-toggle" data-searching={searching} aria-pressed={!hideEmpty}
         onClick={()=>setHideEmpty(!hideEmpty)}>{hideEmpty?'Показать':'Скрыть'} пустые · {vacant.length}</button>}
       {byStage&&!archive&&<button className="journal-link" onClick={editStages}><Settings2 size={15}/>Этапы</button>}
       {(edges.left||edges.right)&&!empty&&<div className="kb-pan">
         <button type="button" aria-label="Прокрутить этапы влево" disabled={!edges.left} onClick={()=>pan(-1)}><ChevronLeft size={17}/></button>
         <button type="button" aria-label="Прокрутить этапы вправо" disabled={!edges.right} onClick={()=>pan(1)}><ChevronRight size={17}/></button>
       </div>}
     </div>
   </div>}
   {message&&<div className="kb-message" role="status">{message}</div>}
   {!empty&&!byStage&&choices.length>1&&choices.length<=3&&<div className="kb-lanes" role="group" aria-label="Итоги звонков">
     {choices.map(l=><button type="button" key={l.id} data-outcome={l.id} aria-pressed={l===current}
       onClick={()=>select(l.id)}><b>{l.group.length}</b><span>{l.id==='accepted'?'С условиями':l.label}</span></button>)}
   </div>}
   {!empty&&current&&<div className="kb-picker" data-outcome={byStage ? undefined : current.id}>
     <button aria-label="Предыдущий этап" disabled={choices.length<2} onClick={()=>shift(-1)}><ChevronLeft size={17}/></button>
     <label><span aria-hidden="true">{current.label}</span><b aria-hidden="true">{current.group.length}</b>
       <select aria-label={byStage ? "Этап канбана" : "Итог звонка"} value={current.id} onChange={e=>select(e.target.value)}>
       {choices.map(l=><option key={l.id} value={l.id}>{l.label} · {l.group.length}</option>)}
     </select><ChevronDown size={16}/></label>
     <button aria-label="Следующий этап" disabled={choices.length<2} onClick={()=>shift(1)}><ChevronRight size={17}/></button>
   </div>}
   {empty&&<p className="kb-help" role="status">{searching?'По вашему запросу ничего не найдено.':!campaign.version?'Опубликуйте настройки кампании.':'После первого звонка здесь появится карточка контакта.'}</p>}
   {(!searching||!empty)&&<div ref={board} className="fn-board kb-board" data-empty={empty} data-single={displayed.length===1} data-mode={groupBy}
     role="region" aria-label="Этапы воронки" tabIndex={0} style={{gridTemplateColumns:displayed.map(l=>l.group.length?'minmax(268px,1.35fr)':'minmax(156px,1fr)').join(' ')}}>
     {displayed.map(l=><section className="fn-column" key={l.id} data-stage={l.id} data-outcome={byStage ? undefined : l.id} data-selected={current===l} aria-label={l.label}
       data-filled={!!l.group.length} data-over={over===l.id} onDragOver={e=>overLane(e,l.id)} onDrop={e=>drop(e,l.id)}
       onDragLeave={e=>{if(!(e.relatedTarget instanceof Node&&e.currentTarget.contains(e.relatedTarget))&&over===l.id)setOver(undefined)}}>
       <h3 title={l.description}><span>{l.label}</span><b>{l.group.length}</b></h3>
       {l.group.length?l.group.map(card=><BoardCard key={card.key} card={card} campaign={campaign} byStage={byStage}
         archive={archive} phone={phone} bans={bans} focused={focusId?card.contact?.id===focusId:card.key===resume?.key}
         moving={drag?.key===card.key} remember={remember} dragging={dragging} cancelDrag={cancelDrag}
         setEdit={setEdit} inspect={inspect} openCall={openCall} refresh={refresh}/>):<div className="kb-empty">
         {drag?'Перенести сюда':l.description||'Нет контактов'}
       </div>}
     </section>)}
   </div>}
   {edit&&<ContactPlan initial={edit.p} live={contacts.find(p=>p.id===edit.p.id)} move={edit.move}
     blocked={bans.has(edit.p.phone)} campaign={campaign} phone={phone}
     onClose={()=>setEdit(undefined)} onSaved={(message,updated)=>{
        setEdit(undefined);tell(message)
        if(byStage)select(laneKey(stageId(updated)))
        else {
          const card=cards.find(c=>c.contact?.id===updated.id)
          if(card)select(boardOutcome({...card,contact:updated,result:updated.result??card.result},
            queueState(campaign,updated,bans.has(updated.phone),phone),bans.has(updated.phone)))
        }
        refresh()
     }}/>}
 </>
}

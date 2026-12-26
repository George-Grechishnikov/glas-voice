import { ArrowUpRight, CalendarClock, ChevronRight, CircleCheck, GripVertical, Headphones, PhoneOff, SquarePen } from 'lucide-react'
import type { Campaign, PhoneStatus } from '../shared.ts'
import { type Card, manualStage, stageId } from './activity.ts'
import { boardOutcome } from './board-lanes.ts'
import { analysisStage } from './analysis-status.ts'
import { stepLabel, stageLabel } from './position-export.ts'
import { fieldRole } from '../field-roles.ts'
import { provisionalFact } from '../shared.ts'
import { itemFact } from './position-fields.ts'
import { factText, itemAmount, positionTitle } from './position-data.ts'
import { offerSummary } from './offer-summary.ts'
import { queueState } from './queue.ts'
import { pretty, phases } from './ui.tsx'
import { ManagerNote } from './ManagerNote.tsx'
import type { Selection } from './Kanban.tsx'

type Props = {
  card: Card, campaign: Campaign, phone: PhoneStatus, bans: ReadonlySet<string>,
  byStage: boolean, archive: boolean, focused: boolean, moving: boolean,
  remember: (card: Card, selector: string) => void, dragging: (card: Card) => void,
  cancelDrag: () => void, setEdit: (selection: Selection) => void,
  inspect: (key: string) => void, openCall: (id: string, ms?: number) => void, refresh: () => void
}

export function BoardCard({card:c,campaign,phone,bans,byStage,archive,focused,moving,
  remember,dragging,cancelDrag,setEdit,inspect,openCall,refresh}: Props) {
   const settings=campaign.config.phone
   const p=c.contact
   const r=c.result
   const blocked=bans.has(c.phone)||!!r&&r.refusal!=='active'
   const analysis=(c.attempt??c.call)?.analysisProgress
   const active=!!analysis||p?.status==='dialing'||p?.status==='ringing'||!!(c.attempt&&!c.attempt.ended&&c.attempt.status==='answered')
   const writable=!!p&&!blocked&&!active&&!!campaign.version
   const status=p?.status??c.call?.status
   const plan=p?queueState(campaign,p,blocked,phone):undefined
   const when=p?.scheduled
   const request=r?.callbackAt
   const outcome=boardOutcome(c,plan,blocked)
   const manual=manualStage(p)
   const schema=c.call?.schema?.fields??campaign.config.fields
   const terms=r?offerSummary(r,schema):[]
   const names=r?.items.map(i=>positionTitle(i,schema)).filter(Boolean).join(', ')
   const canInspect=!!r&&!active
   const call=c.call
   const label=c.company||c.phone||'Без названия'
   const accepted=r?.acceptance?.terms.filter(id=>r.items.some(i=>i.itemId===id)).length
   const seconds=call?.durationMs ? Math.floor(call.durationMs/1000) : 0
   const duration=seconds ? Math.floor(seconds/60)+':'+String(seconds%60).padStart(2,'0') : ''
   const emptyReason=call?.analysis?.status==='failed'?'Сбой разбора':
     !call?.transcript.some(l=>l.speaker==='user'&&l.text.trim())?'Нет реплик собеседника':
     !call.analysis?'Нет автоматического разбора':'Предложение не выделено'
   const quote=(it:typeof terms[number])=>{
     const item=r?.items.find(row=>row.itemId===it.id) ?? null
     const amount=!it.price && itemAmount(call,item,schema)
     const price=it.price?.provisional?'Цена неоднозначна':it.price?.text
     const quoteRequest=itemFact(item,schema,'buyer_quote_request')
     const delivery=schema.find(f=>f.scope==='item' && fieldRole(f)==='delivered_price')
     const delivered=delivery && item?.fields[delivery.id]
     const rate=delivery && delivered?.value!=null && !provisionalFact(delivered)
       ? factText(delivery,delivered.value) : undefined
     const weight=it.weight?.provisional?'Объём неоднозначен':it.weight?.text
     const tax=it.tax?.provisional?'НДС неясен':it.tax?.text
     return <div className="kb-quote" key={it.id} data-saved={it.accepted}>
       <div><b>{it.name}</b>{weight&&<span>{weight}</span>}</div>
       {price&&call&&it.price?.ms!=null?<button type="button" className="kb-price" onClick={()=>{
          remember(c,'kb-price');openCall(call.id,it.price?.ms)
        }} aria-label={'К цене · '+it.name+' · '+price} data-check={it.price?.provisional}>
          <Headphones size={13}/>{price}</button>:
        price ? <span className="kb-plain-price">{price}</span> :
        !amount&&!rate&&<span className="kb-plain-price" data-empty="true">
          {quoteRequest?.value&&!provisionalFact(quoteRequest)?'Запрос цены':'Нет цены'}
        </span>}
       {tax&&<small>{tax}</small>}
       {amount&&<small>{amount.basis==='unclear'?'Названная сумма · единица неясна':amount.basisLabel} · {amount.rubles.toLocaleString('ru-RU')} ₽</small>}
       {rate&&<small>С доставкой · {rate}</small>}
     </div>
   }
   const action=blocked?'Набор запрещён':analysis?analysisStage[analysis.stage]:active?'Идёт вызов':
    plan?.mode==='waiting'?(p?.retryJob?'Повтор':plan.label):stepLabel(c)
   return <article className="fn-card kb-card" data-archive={archive} key={c.key} data-focus={focused} data-outcome={outcome}
      data-moving={moving} draggable={byStage&&writable}
      onDragStart={e=>{
        if(!byStage||!writable){e.preventDefault();return}
        e.dataTransfer.effectAllowed='move'
        e.dataTransfer.setData('application/x-glas-card',c.key)
        dragging(c)
      }} onDragEnd={cancelDrag}>
      <div className="kb-person">
        <div className="fn-id"><strong>{label}</strong>
          {!archive&&c.company&&c.phone&&c.company!==c.phone&&<span>{c.phone}</span>}
        </div>
        <div className="kb-meta">
          {analysis?'Обработка':status && status!=='answered'?phases[status]:duration&&<span>{duration}</span>}
          {p&&<span>Попыток {p.attempts}/{settings.attempts}</span>}
        </div>
        {byStage&&writable&&<GripVertical size={16} aria-hidden="true"/>}
      </div>
      {call&&!active&&!blocked&&outcome==='empty'&&<div className="kb-empty-result">
        <strong>{emptyReason}</strong>

      </div>}
      {!!r?.items.length&&<div className="kb-lots" aria-label={'Позиций · '+r.items.length}>
        {terms.length?<>
          {terms.slice(0,3).map(quote)}
          {terms.length>3&&<details><summary>Ещё позиций · {terms.length-3}</summary>{terms.slice(3).map(quote)}</details>}
        </>:<span>{names||'Позиций · '+r.items.length}</span>}
      </div>}
      {!byStage && p && stageId(p,r) && <div className="kb-stage">{stageLabel(campaign,r,p)}</div>}
      {p&&!archive&&<ManagerNote key={p.id} contact={p} refresh={refresh}/>}
      {!!accepted && (outcome!=='accepted'||accepted!==r?.items.length) && <div className="kb-accepted"><CircleCheck size={14}/>{accepted===r?.items.length
        ? 'Условия сохранены' : 'Условия сохранены · '+accepted+' из '+r?.items.length}</div>}
      <div className="kb-plan" data-status={blocked?'blocked':plan?.mode}>
       {(!canInspect||blocked||plan?.mode==='waiting')&&<strong>{blocked&&<PhoneOff size={13}/>}{action}</strong>}
       {analysis&&r&&<span>Показаны предыдущие данные</span>}
       {manual&&<span>Этап выбрал менеджер</span>}
       {when&&!blocked&&<time dateTime={when}>{plan?.mode==='paused'?'План на паузе · ':''}{pretty(when,settings.timezone)}</time>}
       {plan?.reason&&<span>{plan.reason}</span>}
       {request&&request!==when&&!blocked&&<span>Просьба · {pretty(request,settings.timezone)}</span>}
      </div>
      {writable&&<div className="kb-actions">
        <button type="button" className="kb-schedule"
         aria-label={(when?'Изменить время перезвона':'Назначить перезвон')+' · '+(c.company||c.phone)} onClick={()=>setEdit({p})}><CalendarClock size={15}/>{when?'Время':'Перезвон'}</button>
        <button type="button" className="kb-change" onClick={()=>setEdit({p,move:{to:stageId(p,r)}})}
         aria-label={'Изменить этап · '+(c.company||c.phone)} title="Изменить этап"><SquarePen size={15}/>Этап</button>
      </div>}
      <div className="kb-links">
        {canInspect&&<button className="kb-inspect" type="button" onClick={()=>{
          remember(c,'kb-inspect');inspect(c.key)
        }}>Разбор <ChevronRight size={14}/></button>}
        {c.call&&<button type="button" className="fn-link kb-talk" onClick={()=>{
          remember(c,'kb-talk')
          openCall(c.call!.id,(!manual?r?.evidence?.stage?.ms:undefined)??(c.call!.recording?0:undefined))
        }}>{c.call.recording?<><Headphones size={14}/>Запись</>:<>Разговор <ArrowUpRight size={13}/></>}</button>}
        {c.attempt&&c.attempt.id!==c.call?.id&&<button type="button" className="fn-link kb-attempt" onClick={()=>{
          remember(c,'kb-attempt');openCall(c.attempt!.id,c.attempt!.recording?0:undefined)
        }}>{c.attempt.recording?<><Headphones size={14}/>Запись попытки</>:<>Попытка <ArrowUpRight size={13}/></>}</button>}
        {p&&<a href={'#phone/contacts/'+p.id} onClick={()=>remember(c,'kb-contact')} className="kb-contact">В очередь <ArrowUpRight size={13}/></a>}
      </div>
    </article>
 }

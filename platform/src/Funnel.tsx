import { useEffect, useRef, useState } from 'react'
import { ChevronDown, ArrowUpRight, Columns3, Download, FileJson, ListChecks, PhoneOff, Search, Table2, X } from 'lucide-react'
import type { Call, Campaign, Contact, Fact, Result } from '../shared.ts'
import {actionText,cardsFor,needsReview,nextStep,permitted,type Card} from './activity.ts'
import './funnel.css'
import {Positions,IndicatorList,type Edit} from './Positions.tsx'
import {cell,indicators,rowsFor,unassigned as unassignedMentions} from './position-data.ts'

type Props = {
  view:View,setView:(v:View)=>void,
  campaign:Campaign, contacts:Contact[], calls:Call[],
  openCall:(id:string,ms?:number)=>void, refresh:()=>void,editStages:()=>void
}
type View = 'board'|'table'|'review'|'refusals'

const statusText = {
  queued:'В очереди', dialing:'Набор', ringing:'Вызов', answered:'Ответили',
  busy:'Занято', no_answer:'Нет ответа', rejected:'Вызов отклонён', failed:'Ошибка'
}
const refusalText = {active:'Без отказа',refused_non_target:'Нецелевой',refused_do_not_call:'Не звонить'}
const fmt = (v:Fact['value']|undefined) => v == null ? '—' : typeof v==='boolean' ? v?'Да':'Нет' : String(v)
const timestamp = (ms:number) => Math.floor(ms/60000)+':'+String(Math.floor(ms/1000)%60).padStart(2,'0')
const source = (f:Fact|undefined) => f?.toolCallId ? 'API · '+f.toolCallId :
  f?.quote ? (f.ms!=null ? timestamp(f.ms)+' · ' : '')+'«'+f.quote+'»' : ''
const showDate = (iso:string,zone:string) => {
  try {return new Intl.DateTimeFormat('ru-RU',{dateStyle:'short',timeStyle:'short',timeZone:zone}).format(new Date(iso))}
  catch {return iso}
}

function csvCell(value:unknown){
  let s = value == null ? '' : String(value)
  if (typeof value==='string' && /^(?:[\t\r\n]|[\s\u0000-\u001f\u200b-\u200f]*[=+@\-＝＋＠－])/u.test(s)) s="'"+s
  return '"'+s.replaceAll('"','""')+'"'
}
const stageLabel = (campaign:Campaign,r:Result|null)=>campaign.config.stages.find(s=>s.id===r?.stageId)?.label ?? r?.stageId ?? 'Без этапа'
const stepLabel = (c:Card) => {
  const action=nextStep(c.contact,c.result)
  return action?actionText[action]:'—'
}
const refused=(c:Card):c is Card & {result:Result}=>!!c.result && c.result.refusal!=='active'
const enabled=(campaign:Campaign,p?:Contact)=>!!p?.scheduled&&!campaign.paused&&permitted(campaign,p)
function reviewReason(c:Card,campaign:Campaign) {
  const p=c.contact
  if(p && ['busy','no_answer','failed','rejected'].includes(p.status)){
    if(c.attempt?.error)return c.attempt.error
    if((p.status==='busy'||p.status==='no_answer') && p.attempts>=campaign.config.phone.attempts)
      return 'Лимит попыток исчерпан. Автоповтор отключён.'
    return 'Разговор не состоялся. Автоповтор отключён.'
  }
  if(p?.nextAction==='manager_review' && c.result?.action!=='manager_review')return 'Следующий звонок требует проверки менеджером.'
  return c.result?.reason
}
function exportCards(cards:Card[],campaign:Campaign,format:'csv'|'json',view:View){
  const fields = campaign.config.fields
  const pending=(result:Card['result'],call:Card['call'],item:ReturnType<typeof rowsFor>[number])=>
    indicators(result,call,item,call?.schema?.fields??fields).filter(v=>v.kind==='check').map(({id,label,text,note,ms})=>
      ({itemId:item?.itemId??null,id,label,text,note,ms}))
  let body:string
  if(format==='json') {
    body=JSON.stringify({
      campaignId:campaign.id,fields,stages:campaign.config.stages,timezone:campaign.config.phone.timezone,
      records:cards.map(({company,phone,contact,call,attempt,result})=>({company,phone,
        contactId:contact?.id ?? call?.contactId,callId:call?.id??attempt?.id,version:call?.version??attempt?.version,
        started:call?.started??attempt?.started,status:contact?.status ?? call?.status,
        lastCallId:contact?.lastCallId??call?.id,lastAttemptAt:attempt?.started??call?.started,
        resultCallId:call?.id??null,schema:call?.schema,attempts:contact?.attempts,scheduled:contact?.scheduled,
        nextAction:nextStep(contact,result)??null,paused:contact?.paused,campaignPaused:!!campaign.paused,
        autoScheduled:enabled(campaign,contact),result,
        unassigned:unassignedMentions(call,call?.schema?.fields??fields),
        unconfirmed:rowsFor(result).flatMap(item=>pending(result,call,item))}))
    },null,2)
  } else {
    const header=['Звонок','Контакт','Версия','Начало','Предприятие','Телефон','Статус','Этап',
      'Действие','Статус отказа','Причина по разговору','Источник отказа','Запрос перезвона','Перезвон UTC','План UTC',
      'Последняя попытка','Время попытки UTC','Попыток','Контакт на паузе','Кампания на паузе','Автоповтор разрешён','ID позиции',
      ...fields.flatMap(f=>[f.label,f.label+' · источник',f.label+' · вопрос, мс',f.label+' · подтверждение, мс',f.label+' · дополнительные источники']),'На проверке · не подтверждено','Без привязки к партии · по звонку']
    const data=cards.flatMap(card=>{
      const {company,phone,call,attempt,contact,result:r}=card
      return rowsFor(r).map((item,index)=>[
      call?.id??attempt?.id,contact?.id ?? call?.contactId,call?.version??attempt?.version,call?.started??attempt?.started,
      company,phone,contact?.status ?? call?.status,r?stageLabel(campaign,r):null,stepLabel(card),
      r?refusalText[r.refusal]:null,r?.reason,source(r?.evidence?.refusal),
      source(r?.evidence?.callback),r?.callbackAt,contact?.scheduled,contact?.lastCallId??call?.id,attempt?.started??call?.started,contact?.attempts,
      contact&&fmt(contact.paused),fmt(!!campaign.paused),fmt(enabled(campaign,contact)),item?.itemId,
      ...fields.flatMap(f=>{ const v=cell(r,item,f); return [v.value,source(v),v.readbackMs,v.confirmedMs,v.related?.map(q=>timestamp(q.ms)+' '+q.quote).join(' | ')] }),
      pending(r,call,item).map(v=>[v.label,v.text,v.note,v.ms!=null?timestamp(v.ms):''].filter(Boolean).join(' · ')).join(' | '),
      index===0?unassignedMentions(call,call?.schema?.fields??fields).map(m=>m.label+' · '+timestamp(m.ms)+' · '+m.quote).join(' | '):''
      ])
    })
    body='\uFEFF'+[header,...data].map(line=>line.map(csvCell).join(';')).join('\r\n')
  }
  const link=document.createElement('a')
  link.download='funnel-'+view+'-'+new Date().toISOString().slice(0,10)+'.'+format
  link.href=URL.createObjectURL(new Blob([body],{type:format==='csv'?'text/csv;charset=utf-8':'application/json'}))
  link.click()
  setTimeout(()=>URL.revokeObjectURL(link.href),1000)
}

function Editor({edit,close,success,openCall}:{edit:Edit,close:()=>void,success:()=>void,openCall:Props['openCall']}){
  const {call,field,itemId,fact}=edit
  const lines=call.transcript.map((l,i)=>({...l,i})).filter(l=>l.speaker==='user' && l.text.trim())
  const critical=['price','volume','vat','floor_vat','delivered_price','delivered_vat','wheat_class','protein','moisture','gluten'].includes(field.id)
  const tools=call.tools.filter(t=>!critical && t.ok && t.status>=200 && t.status<300)
  const initial=lines.find(l=>l.ms===fact.ms && l.text.includes(fact.quote ?? ''))
  const [proof,setProof]=useState(initial?'line:'+initial.i:fact.toolCallId?'tool:'+fact.toolCallId:'')
  const [quote,setQuote]=useState(fact.quote ?? '')
  const [confirmation,setConfirmation]=useState(fact.confirmedMs?.toString() ?? '')
  const [value,setValue]=useState(String(fact.value ?? ''))
  const [clear,setClear]=useState(false)
  const [error,setError]=useState('')
  const [busy,setBusy]=useState(false)
  const dialog=useRef<HTMLDialogElement>(null)
  useEffect(()=>{
    const d=dialog.current!
    d.showModal()
    return ()=>d.close()
  },[])
  const line=lines.find(l=>proof==='line:'+l.i)
  const tool=tools.find(t=>proof==='tool:'+t.id)
  const showConfirm=(critical || field.type==='number') && !!line && !clear
  function selectProof(id:string){
    setProof(id); setConfirmation('')
    setQuote(lines.find(l=>id==='line:'+l.i)?.text ?? '')
  }
  async function submit(){
    setError('')
    let parsed:Fact['value']=value.trim()
    if(clear) parsed=null
    else if (!parsed) return setError('Введите значение или выберите очистку.')
    else if(field.type==='number') {
      parsed=Number(parsed.replace(',','.'))
      if(!Number.isFinite(parsed)) return setError('Укажите число.')
    } else if(field.type==='boolean') parsed=parsed==='true'
    else if(field.type==='datetime' && (!Number.isFinite(Date.parse(parsed)) || !/(?:Z|[+-]\d\d:\d\d)$/iu.test(parsed)))
      return setError('Укажите время в формате ISO 8601 с часовым поясом.')
    const updated:Fact={value:parsed}
    if (!clear) {
      if(line) {
        if(!quote.trim() || !line.text.includes(quote.trim())) return setError('Оставьте точную цитату выбранной реплики.')
        updated.ms=line.ms
        updated.quote=quote.trim()
        if(showConfirm && !confirmation) return setError('Выберите ответ после устной сверки.')
        if(showConfirm) updated.confirmedMs=Number(confirmation)
      } else if(tool) updated.toolCallId=tool.id
      else return setError('Выберите источник этого значения.')
    }
    setBusy(true)
    try{
      const response=await fetch('/api/calls/'+encodeURIComponent(call.id)+'/correct',{
        method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({itemId,field:field.id,fact:updated})})
      const body=await response.json()
      if(!response.ok || !body.ok) throw Error(body.error || 'Проверьте значение и источник.')
      success()
    } catch (e) {setError(e instanceof Error ? e.message : 'Не удалось сохранить исправление.'); setBusy(false)}
  }
  return <dialog className="fn-edit" ref={dialog} aria-labelledby="fn-title" onCancel={e=>{e.preventDefault(); if(!busy) close()}}>
    <form className="stack" onSubmit={e=>{e.preventDefault();void submit()}}>
      <div className="block-head"><div><h3 id="fn-title">{field.label}</h3>
        <p>{call.company || call.phone}{itemId&&call.result&&call.result.items.length>1?' · Позиция '+(call.result.items.findIndex(i=>i.itemId===itemId)+1):''}</p></div>
        <button type="button" className="iconbtn" aria-label="Закрыть" disabled={busy} onClick={close}><X size={18}/></button>
      </div>
      <label className="field"><span>Значение</span>
      {field.type==='boolean'||field.type==='enum' ?
        <select value={value} onChange={e=>setValue(e.target.value)} disabled={clear} required>
          <option value="">Выберите</option>
          {(field.type==='boolean'?[true,false]:field.options ?? []).map(v=><option key={String(v)} value={String(v)}>{fmt(v)}</option>)}
        </select> :
        <input type={field.type==='date'?'date':'text'} inputMode={field.type==='number'?'decimal':'text'}
          value={value} disabled={clear} onChange={e=>setValue(e.target.value)} required/>}
      </label>
      {field.type==='datetime' && <small className="muted">Дата и время в ISO 8601 с часовым поясом.</small>}
      {fact.value!=null && <label className="fn-clear"><input type="checkbox" checked={clear} onChange={e=>setClear(e.target.checked)}/>Очистить поле</label>}
      {!clear && <>
        <label className="field"><span>Источник</span>
          <select value={proof} onChange={e=>selectProof(e.target.value)} required>
            <option value="">Выберите реплику или ответ API</option>
            {lines.map(l=><option key={l.i} value={'line:'+l.i}>{timestamp(l.ms)} · {l.text}</option>)}
            {tools.map(t=><option key={t.id} value={'tool:'+t.id}>API · {t.name} · {t.id}</option>)}
          </select>
        </label>
        {line && <label className="field"><span>Дословная цитата собеседника</span>
          <textarea value={quote} onChange={e=>setQuote(e.target.value)} rows={3} required/></label>}
        {showConfirm && <label className="field"><span>Подтверждение после сверки</span>
          <select value={confirmation} onChange={e=>setConfirmation(e.target.value)} required>
            <option value="">Выберите следующую реплику</option>
            {lines.filter(l=>l.i>line.i && call.transcript[l.i-1]?.speaker==='assistant').map(l=>
              <option key={l.i} value={l.ms}>{timestamp(l.ms)} · {l.text}</option>)}
          </select>
        </label>}
      </>}
      {error && <div role="alert" className="fn-err">{error}</div>}
      <div className="fn-commands">
        <button type="button" className="btn small" disabled={busy} onClick={()=>{close();openCall(call.id,line?.ms)}}>К звонку <ArrowUpRight size={14}/></button>
        <button className="btn primary" disabled={busy}>{busy?'Сохраняю…':'Сохранить'}</button>
      </div>
    </form>
  </dialog>
}

export default function Funnel({view,setView,campaign,contacts,calls,openCall,refresh,editStages}:Props){
  const [query,setQuery]=useState('')
  const [edit,setEdit]=useState<Edit|null>(null)
  const {fields,stages,phone}=campaign.config
  const all=cardsFor(contacts,calls)
  const needle=query.trim().toLowerCase().replace(/\s+/gu,' ')
  const normalized=(s:string)=>s.toLowerCase().replace(/\s+/gu,' ').replace(/(\d) (?=\d)/gu,'$1')
  const cards=all.filter(c=>!needle||[c.company,c.phone,...rowsFor(c.result).flatMap(item=>
    indicators(c.result,c.call,item,c.call?.schema?.fields??fields).map(v=>v.kind==='empty'?'':v.label+' '+v.text))].some(v=>normalized(v).includes(normalized(needle))))
  const review=cards.filter(needsReview)
  const refusals=cards.filter(refused)
  const lots=cards.filter(c=>c.result||c.call?.status==='answered')
  const visible=view==='refusals'?refusals:view==='review'?review:view==='table'?lots:cards
  const tabs=[
    {id:'board',label:'Канбан',icon:Columns3,count:cards.length},
    {id:'table',label:'Позиции',icon:Table2,count:lots.reduce((n,c)=>n+(c.result?.items.length||1),0)},
    {id:'review',label:'На проверку',icon:ListChecks,count:review.length},
    {id:'refusals',label:'Отказы',icon:PhoneOff,count:refusals.length},
  ] as const
  const columns:Array<{id:string|null,label:string,description:string}>=stages.slice()
  const unassigned=(c:Card)=>!stages.some(s=>s.id===c.result?.stageId)
  if(cards.some(unassigned)) columns.push({id:null,label:'Без этапа',description:'Этап ещё не определён'})
  const identity=(c:Card)=><div className="fn-id"><strong>{c.company || c.phone || 'Без названия'}</strong>
    {c.company && c.phone && <span>{c.phone}</span>}</div>
  const origin=(card:Card,proof:Fact|undefined,text:string,extra='')=>card.call && (proof?.quote||proof?.toolCallId)?
    <button className="fn-link" title={source(proof)} onClick={()=>openCall(card.call!.id,proof.ms)}>
      {text}<ArrowUpRight size={13}/></button> : <span className={extra}>{text}</span>
  function journal(c:Card,ms?:number){
    return <>
      {c.call&&<button className="fn-link" onClick={()=>openCall(c.call!.id,ms)}>К разговору <ArrowUpRight size={14}/></button>}
      {c.attempt&&c.attempt.id!==c.call?.id&&<button className="fn-link" onClick={()=>openCall(c.attempt!.id)}>К попытке <ArrowUpRight size={14}/></button>}
    </>
  }
  const outcome=(c:Card)=>{
    const status=c.contact?.status??c.call?.status
    return [status&&statusText[status],stepLabel(c),refused(c)&&refusalText[c.result.refusal]].filter(Boolean).join(' · ')
  }
  const scheduled=(c:Card)=> {
    if(refused(c))return null
    const at=c.contact?.scheduled
    const requested=c.result?.callbackAt
    return <>
      {at&&<div className="fn-time">{enabled(campaign,c.contact)?'В очереди':'План на паузе'} · {showDate(at,phone.timezone)}</div>}
      {requested&&<div className="fn-time">Запрос · {origin(c,c.result?.evidence?.callback,showDate(requested,phone.timezone))}</div>}
    </>
  }
  return <div className="fn-root stack">
    <div className="fn-bar">
      <label className="fn-view">
        <select value={view} aria-label="Вид воронки" onChange={e=>setView(e.target.value as View)}>
         {tabs.map(({id,label,count})=><option key={id} value={id}>{label}{count?' · '+count:''}</option>)}
        </select><ChevronDown size={16}/>
      </label>
      <div className="tabs fn-tabs">
        {tabs.map(({id,icon:Icon,label,count})=><button key={id} className={view===id?'active':''} aria-pressed={view===id}
          onClick={()=>setView(id)}><Icon size={15}/>{label}<span>{count}</span></button>)}
      </div>
      {visible.length>0&&<div className="row fn-export">
        <button className="btn small" disabled={!visible.length} onClick={()=>exportCards(visible,campaign,'csv',view)}><Download size={15}/>CSV</button>
        <button className="btn small" disabled={!visible.length} onClick={()=>exportCards(visible,campaign,'json',view)}><FileJson size={15}/>JSON</button>
      </div>}
    </div>
    {all.length>0 && <div className="fn-bar"><label className="fn-search"><Search size={16}/>
      <input type="search" value={query} placeholder="Контакт или условие сделки" aria-label="Поиск по контакту и условиям" onChange={e=>setQuery(e.target.value)}/></label>
      <span className="muted">Время кампании · {phone.timezone}</span></div>}
    {view==='board' && <div className="fn-context">
       <span>{!campaign.version?'Опубликуйте кампанию, чтобы запустить воронку.':!all.length?'Этапы заполняются по итогам звонков.':'Этапы опубликованной версии '+campaign.version}</span>
       <button className="journal-link" onClick={editStages}>Настроить этапы <ArrowUpRight size={15}/></button>
    </div>}
    {view==='board' && <div className={'fn-board'+(!all.length?' unfilled':'')} role="region" aria-label="Этапы воронки" tabIndex={0}
      style={{gridTemplateColumns:'repeat('+Math.max(1,columns.length)+', minmax(187px,1fr))'}}>
      {columns.map(stage=>{
        const group=cards.filter(c=>stage.id===null?unassigned(c):c.result?.stageId===stage.id)
        return <section className="fn-column" key={stage.id ?? ''}>
          <h3><span>{stage.label}</span><b>{group.length}</b></h3>
          {!group.length && <div className="fn-lane-empty">{stage.description || 'Нет контактов'}</div>}
          {group.map(c=><article className="fn-card" key={c.key}>
            {identity(c)}
            <div className={'fn-status'+(refused(c)?' fn-stop':'')}>{outcome(c)}</div>
            {!!c.result?.items.length && <span>Позиций · {c.result.items.length}</span>}
            {scheduled(c)}
            {journal(c,c.result?.evidence?.stage?.ms)}
          </article>)}
        </section>})}
    </div>}
    {view==='table' && <div className="panel fn-list">{visible.length>0&&
      <Positions cards={visible} fields={fields} openCall={openCall} edit={setEdit} caption={stepLabel}
        details={c=><>
          {c.company&&c.phone&&<span>{c.phone}</span>}
          {origin(c,c.result?.evidence?.stage,stageLabel(campaign,c.result))}
          {scheduled(c)}
          {c.attempt&&c.attempt.id!==c.call?.id&&<button className="fn-link" onClick={()=>openCall(c.attempt!.id)}>К попытке <ArrowUpRight size={14}/></button>}
        </>}/>}
     {!visible.length&&<div className="fn-blank"><Table2 size={24}/><h3>{query?'Ничего не найдено':'Пока нет позиций'}</h3><p>{query?'Попробуйте другое название, условие или телефон.':'Здесь появится отдельная строка для каждой партии из разговора.'}</p></div>}
    </div>}
    {!all.length&&(view==='review'||view==='refusals')&&<div className="fn-blank panel" key={view}>
     {view==='review'?<ListChecks size={25}/>:<PhoneOff size={25}/>}
     <h3>{view==='review'?'Нет задач на проверку':'Отказов пока нет'}</h3>
     <p>{view==='review'?'Здесь можно проверить спорные данные по цитате и записи разговора.':'При отказе автодозвон остановится. Контакт и причина сохранятся здесь.'}</p>
    </div>}
    {(view==='review'||view==='refusals') && visible.map(c=>{
      const proof=c.result?.evidence?.refusal
      const status=c.contact?.status ?? c.call?.status
      const latest=c.attempt??c.call
      const why=reviewReason(c,campaign)
      const unattached=unassignedMentions(c.call,c.call?.schema?.fields??fields)
      const showReview=view==='review'&&!!c.result&&!!c.call?.analysis?.mentions.length
      return <article className={'panel fn-list'+(view==='review'?' pos-review':'')} key={c.key}>
        <div className="fn-details">
          <div className="fn-bar">{identity(c)}{journal(c,proof?.ms)}</div>
          <div className="fn-tags">
            {view==='refusals' && c.result && <span className="fn-status fn-stop">{refusalText[c.result.refusal]}</span>}
            {status && <span>{statusText[status]}</span>}
            <span>{stageLabel(campaign,c.result)}</span>
            {latest && <span>{showDate(latest.started,phone.timezone)}</span>}
          </div>
          {!showReview&&<p>{view==='refusals'?c.result?.reason:why}</p>}
          {proof?.quote && origin(c,proof,'«'+proof.quote+'»')}
          {scheduled(c)}
        </div>
        {view==='review'&&!!unattached.length&&c.call&&<section className="pos-unattached">
          <h4>Без привязки к партии</h4>
          <p>Проверьте по записи, к какой позиции относятся слова собеседника.</p>
          {unattached.map((m,i)=><button key={i} onClick={()=>openCall(c.call!.id,m.ms)}>
            <b>{m.label}</b><span>«{m.quote}»</span><small>{timestamp(m.ms)} ↗</small>
          </button>)}
        </section>}
        {view==='review' && c.result && rowsFor(c.result).map((item,i)=><div className="pos-wrap" key={item?.itemId??'contact'}>
          {c.result!.items.length>1&&<h4 className="pos-number">Позиция {i+1}</h4>}
          <IndicatorList card={c} item={item} rows={indicators(c.result,c.call,item,c.call?.schema?.fields??fields)} edit={setEdit} openCall={openCall}/>
        </div>)}
        {showReview&&why&&<details className="pos-why"><summary>Почему нужна проверка</summary><p>{why}</p></details>}
      </article>
    })}
    {all.length>0 && !visible.length && view!=='table' && <div className="panel fn-note">{query?'По вашему запросу ничего не найдено':
      view==='review'?'Нет результатов для ручной проверки':'Отказов пока нет'}</div>}
    {edit && <Editor edit={edit} close={()=>setEdit(null)} success={()=>{setEdit(null);refresh()}} openCall={openCall}/>}
  </div>
}

import { useEffect, useMemo, useRef, useState } from 'react'
import { ChevronDown, ArrowUpRight, Columns3, Download, FileJson, ListChecks, PhoneOff, Search, Table2, X } from 'lucide-react'
import type { Call, Campaign, Contact, Fact, Result, PhoneStatus } from '../shared.ts'
import {cardsFor,needsReview,refusalCards,manualStage,type Card} from './activity.ts'
import {serializeCards,refusalText,fmt,timestamp,source,stageLabel,stepLabel,enabled} from './position-export.ts'
import './funnel.css'
import {Kanban} from './Kanban.tsx'
import {Positions,positionLabel,type Edit} from './Positions.tsx'
import {ReviewFields} from './ReviewFields.tsx'
import {indicators,isPrice,rowsFor,unassigned as unassignedMentions} from './position-data.ts'
import {fieldRole} from '../field-roles.ts'
import {searchKey} from './search-key.ts'

type Props = {
  phoneStatus:PhoneStatus,bans:ReadonlySet<string>,focusId?:string,
  view:View,setView:(v:View)=>void,
  campaign:Campaign, contacts:Contact[], calls:Call[],
  openCall:(id:string,ms?:number)=>void, refresh:()=>void,editStages:()=>void
}
type View = 'board'|'table'|'review'|'refusals'

const statusText = {
  queued:'В очереди', dialing:'Набор', ringing:'Вызов', answered:'Ответили',
  busy:'Занято', no_answer:'Нет ответа', rejected:'Вызов отклонён', failed:'Ошибка'
}
const showDate = (iso:string,zone:string) => {
  try {return new Intl.DateTimeFormat('ru-RU',{dateStyle:'short',timeStyle:'short',timeZone:zone}).format(new Date(iso))}
  catch {return iso}
}

const refused=(c:Card):c is Card & {result:Result}=>!!c.result && c.result.refusal!=='active'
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
  const body=serializeCards(cards,campaign,format)
  const link=document.createElement('a')
  link.download='funnel-'+view+'-'+new Date().toISOString().slice(0,10)+'.'+format
  link.href=URL.createObjectURL(new Blob([body],{type:format==='csv'?'text/csv;charset=utf-8':'application/json'}))
  link.click()
  setTimeout(()=>URL.revokeObjectURL(link.href),1000)
}

function Editor({edit,live,close,success,refresh,openCall}:{
  edit:Edit,live:Call|undefined,close:()=>void,success:()=>void,refresh:Props['refresh'],openCall:Props['openCall']
}){
  const {call,field,itemId,fact}=edit
  const fields=itemId?call.result?.items.find(i=>i.itemId===itemId)?.fields:call.result?.fields
  const previousFact=fields?.[field.id]??null
  const stale=useMemo(()=>!live||live.analysisAt!==call.analysisAt||
    JSON.stringify(live.result)!==JSON.stringify(call.result)||
    JSON.stringify(live.transcript)!==JSON.stringify(call.transcript),[live,call])
  const index=itemId&&call.result?call.result.items.findIndex(item=>item.itemId===itemId):-1
  const lines=call.transcript.map((l,i)=>({...l,i})).filter(l=>l.speaker==='user'&&l.source!=='local'&&l.text.trim())
  const critical=['price','volume','vat','floor_vat','delivered_price','delivered_vat','wheat_class','protein','moisture','gluten'].includes(fieldRole(field)??'')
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
  const price=isPrice(field)
  const showConfirm=(critical || field.type==='number') && !!line && !clear && !price
  function selectProof(id:string){
    setProof(id); setConfirmation('')
    setQuote(lines.find(l=>id==='line:'+l.i)?.text ?? '')
  }
  async function submit(){
    if(stale||busy)return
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
        if(showConfirm||price&&confirmation&&quote.trim()===fact.quote&&parsed===fact.value)
          updated.confirmedMs=Number(confirmation)
      } else if(tool) updated.toolCallId=tool.id
      else return setError('Выберите источник этого значения.')
    }
    setBusy(true)
    try{
      const response=await fetch('/api/calls/'+encodeURIComponent(call.id)+'/correct',{
        method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({itemId,field:field.id,fact:updated,previousFact,analysisAt:call.analysisAt??null})})
      const body=await response.json()
      if(response.status===409){
        refresh()
        throw Error(body.error||'Данные изменились. Проверьте позицию перед повторным сохранением.')
      }
      if(!response.ok || !body.ok) throw Error(body.error || 'Проверьте значение и источник.')
      success()
    } catch (e) {setError(e instanceof Error ? e.message : 'Не удалось сохранить исправление.'); setBusy(false)}
  }
  return <dialog className="fn-edit" ref={dialog} aria-labelledby="fn-title" onCancel={e=>{e.preventDefault(); if(!busy) close()}}>
    <form className="stack" onSubmit={e=>{e.preventDefault();void submit()}}>
      <div className="block-head"><div><h3 id="fn-title">{field.label}</h3>
        <p>{call.company || call.phone}{index>=0&&call.result?' · '+positionLabel(call.result.items[index],index,call.schema?.fields):''}</p></div>
        <button type="button" className="iconbtn" aria-label="Закрыть" disabled={busy} onClick={close}><X size={18}/></button>
      </div>
      <label className="field"><span>Значение</span>
      {field.type==='boolean'||field.type==='enum' ?
        <select value={value} onChange={e=>setValue(e.target.value)} disabled={clear||busy} required>
          <option value="">Выберите</option>
          {(field.type==='boolean'?[true,false]:field.options ?? []).map(v=><option key={String(v)} value={String(v)}>{fmt(v)}</option>)}
        </select> :
        <input type={field.type==='date'?'date':'text'} inputMode={field.type==='number'?'decimal':'text'}
          value={value} disabled={clear||busy} onChange={e=>setValue(e.target.value)} required/>}
      </label>
      {field.type==='datetime' && <small className="muted">Дата и время в ISO 8601 с часовым поясом.</small>}
      {fact.value!=null && <label className="fn-clear"><input type="checkbox" disabled={busy} checked={clear} onChange={e=>setClear(e.target.checked)}/>Очистить поле</label>}
      {!clear && <>
        <label className="field"><span>Источник</span>
          <select value={proof} disabled={busy} onChange={e=>selectProof(e.target.value)} required>
            <option value="">{tools.length?'Выберите реплику или ответ API':'Выберите реплику собеседника'}</option>
            {lines.map(l=><option key={l.i} value={'line:'+l.i}>{timestamp(l.ms)} · {l.text}</option>)}
            {tools.map(t=><option key={t.id} value={'tool:'+t.id}>API · {t.name} · {t.id}</option>)}
          </select>
        </label>
        {line && <label className="field"><span>Дословная цитата собеседника</span>
          <textarea value={quote} disabled={busy} onChange={e=>setQuote(e.target.value)} rows={3} required/></label>}
        {price && <small className="muted">Укажите слова продавца с ценой этой партии. Единица веса может быть в вопросе менеджера.</small>}
        {showConfirm && <label className="field"><span>Подтверждение после сверки</span>
          <select value={confirmation} disabled={busy} onChange={e=>setConfirmation(e.target.value)} required>
            <option value="">Выберите следующую реплику</option>
            {lines.filter(l=>l.i>line.i && call.transcript[l.i-1]?.speaker==='assistant').map(l=>
              <option key={l.i} value={l.ms}>{timestamp(l.ms)} · {l.text}</option>)}
          </select>
        </label>}
      </>}
      {stale?<div role="alert" className="fn-err">Данные разговора изменились. Скопируйте нужные правки и откройте позицию заново.</div>:
        error&&<div role="alert" className="fn-err">{error}</div>}
      <div className="fn-commands">
        <button type="button" className="btn small" disabled={busy} onClick={()=>{close();openCall(call.id,line?.ms)}}>К звонку <ArrowUpRight size={14}/></button>
        <button className="btn primary" disabled={busy||stale}>{busy?'Сохраняю…':'Сохранить'}</button>
      </div>
    </form>
  </dialog>
}

export default function Funnel({phoneStatus,bans,focusId,view,setView,campaign,contacts,calls,openCall,refresh,editStages}:Props){
  const [query,setQuery]=useState('')
  const [edit,setEdit]=useState<Edit|null>(null)
  const activeCall=edit&&contacts.some(p=>p.id===edit.call.contactId&&p.lastCallId===edit.call.id)
    ?calls.find(call=>call.id===edit.call.id):undefined
  const {fields,phone}=campaign.config
  const all=cardsFor(contacts,calls)
  const needle=searchKey(query)
  function matches(c:Card) {
    if(!needle) return true
    const identity=[c.company,c.phone,stageLabel(campaign,c.result,c.contact),c.result?.reason,
      source(c.result?.evidence?.refusal??c.result?.evidence?.declined),
      c.result?.conversationDeclined?'Отказ от разговора':refused(c)?refusalText[c.result.refusal]:'']
    if(identity.some(v=>searchKey(v).includes(needle))) return true
    return rowsFor(c.result).some(item=>
      indicators(c.result,c.call,item,c.call?.schema?.fields??fields).some(v=>
        v.kind!=='empty' && [v.label,v.text,...v.clips.map(q=>q.text)].map(searchKey).join(' ').includes(needle)))
  }
  const cards=all.filter(matches)
  const review=cards.filter(needsReview)
  const refusals=refusalCards(all,calls).filter(matches)
  const lots=cards.filter(c=>c.result||c.call?.status==='answered')
  const visible=view==='refusals'?refusals:view==='review'?review:view==='table'?lots:cards
  const tabs=[
    {id:'board',label:'Канбан',icon:Columns3,count:cards.length},
    {id:'table',label:'Позиции',icon:Table2,count:lots.reduce((n,c)=>n+(c.result?.items.length||1),0)},
    {id:'review',label:'На проверку',icon:ListChecks,count:review.length},
    {id:'refusals',label:'Отказы',icon:PhoneOff,count:refusals.length},
  ] as const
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
    {view==='board'&&<Kanban campaign={campaign} cards={cards} contacts={contacts} phone={phoneStatus}
      editStages={editStages} openCall={openCall} refresh={refresh} bans={bans} focusId={focusId} searching={!!needle}/>}
    {view==='table' && <div className="panel fn-list">{visible.length>0&&
      <Positions cards={visible} fields={fields} openCall={openCall} edit={setEdit} caption={stepLabel}
        details={c=><>
          {c.company&&c.phone&&<span>{c.phone}</span>}
          {origin(c,manualStage(c.contact)?undefined:c.result?.evidence?.stage,stageLabel(campaign,c.result,c.contact))}
          {scheduled(c)}
          {c.attempt&&c.attempt.id!==c.call?.id&&<button className="fn-link" onClick={()=>openCall(c.attempt!.id)}>К попытке <ArrowUpRight size={14}/></button>}
        </>}/>}
     {!visible.length&&<div className="fn-blank"><Table2 size={24}/><h3>{query?'Ничего не найдено':'Пока нет позиций'}</h3><p>{query?'Попробуйте другое название, условие или телефон.':'Здесь появится отдельная строка для каждой партии из разговора.'}</p></div>}
    </div>}
    {!all.length&&(view==='review'||view==='refusals')&&<div className="fn-blank panel" key={view}>
     {view==='review'?<ListChecks size={25}/>:<PhoneOff size={25}/>}
     <h3>{view==='review'?'Нет задач на проверку':'Отказов пока нет'}</h3>
     <p>{view==='review'?'Здесь можно проверить спорные данные по цитате и записи разговора.':'Здесь появятся запреты на звонки и нецелевые контакты. Просьбы закончить текущий разговор попадут в «На проверку».'}</p>
    </div>}
    {(view==='review'||view==='refusals') && visible.map(c=>{
      const proof=c.result?.evidence?.refusal??c.result?.evidence?.declined
      const status=c.contact?.status ?? c.call?.status
      const latest=c.attempt??c.call
      const why=reviewReason(c,campaign)
      const schema=c.call?.schema?.fields??fields
      const unattached=unassignedMentions(c.call,schema)
      const showReview=view==='review'&&!!c.result&&!!c.call?.analysis?.mentions.length
      return <article className={'panel fn-list'+(view==='review'?' pos-review':'')} key={c.key}>
        <div className="fn-details">
          <div className="fn-bar">{identity(c)}{journal(c,proof?.ms)}</div>
          <div className="fn-tags">
            {view==='refusals' && c.result && <span className="fn-status fn-stop">{refusalText[c.result.refusal]}</span>}
            {c.result?.conversationDeclined&&<span className="fn-status">Отказ от разговора · автоповтор снят</span>}
            {status && <span>{statusText[status]}</span>}
            <span>{stageLabel(campaign,c.result,c.contact)}</span>
            {latest && <span>{showDate(latest.started,phone.timezone)}</span>}
          </div>
          {!showReview&&<p>{view==='refusals'?c.result?.reason:why}</p>}
          {proof?.quote && origin(c,proof,'«'+proof.quote+'»')}
          {proof?.related?.map(q=><div key={q.ms}>{origin(c,{...q,value:null},'«'+q.quote+'»')}</div>)}
          {scheduled(c)}
          {view==='review' && c.call && !c.call.edited && <>
            {c.call.analysis?.priceCandidates?.map(p=>
              <button type="button" className="pos-price-review" key={p.ms} onClick={()=>openCall(c.call!.id,p.ms)}>
                Сверить по записи · {p.rubles.toLocaleString('ru-RU')} ₽/т · возможная цена
              </button>)}
            {c.call.analysis?.gapPriceConflicts?.map(g=>
              <button type="button" className="pos-price-review" key={g.ms} onClick={()=>openCall(c.call!.id,g.ms)}>
                Сверить две версии цены в пропущенной реплике
              </button>)}
          </>}
        </div>
        {view==='review'&&c.result&&<ReviewFields card={c} result={c.result} schema={schema} edit={setEdit} openCall={openCall}/>}
        {view==='review'&&!!unattached.length&&c.call&&<section className="pos-unattached">
          <h4>Без привязки к партии</h4>
          <p>Проверьте по записи, к какой позиции относятся слова собеседника.</p>
          {unattached.map((m,i)=><button key={i} onClick={()=>openCall(c.call!.id,m.ms)}>
            <b>{m.label}</b><span>«{m.quote}»</span><small>{timestamp(m.ms)} ↗</small>
          </button>)}
        </section>}
        {showReview&&why&&<details className="pos-why"><summary>Почему нужна проверка</summary><p>{why}</p></details>}
      </article>
    })}
    {all.length>0 && !visible.length && view!=='table' && view!=='board' && <div className="panel fn-note">{query?'По вашему запросу ничего не найдено':
      view==='review'?'Нет результатов для ручной проверки':'Отказов пока нет'}</div>}
    {edit && <Editor edit={edit} live={activeCall} refresh={refresh} close={()=>setEdit(null)} success={()=>{setEdit(null);refresh()}} openCall={openCall}/>}
  </div>
}

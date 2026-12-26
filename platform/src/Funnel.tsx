import { useEffect, useMemo, useState, useSyncExternalStore } from 'react'
import { Columns2, ChevronLeft, ArrowUpRight, ListChecks, PhoneOff, Table2, X } from 'lucide-react'
import type { Call, Campaign, Contact, Fact, Result, PhoneStatus } from '../shared.ts'
import {cardsFor,refusalCards,manualStage,type Card} from './activity.ts'
import {serializeCards,serializeTable,refusalText,timestamp,source,stageLabel,stepLabel,enabled} from './position-export.ts'
import './funnel.css'
import { availablePositions, changeSelection, type Selection } from './shortlist.ts'
import { CompareOffers } from './CompareOffers.tsx'
import { CrmHeader, type CrmView } from './CrmHeader.tsx'
import { workPlan } from '../work-plan.ts'
import {Kanban} from './Kanban.tsx'
import {Positions,defaultColumns,type Edit} from './Positions.tsx'
import {ReviewFields} from './ReviewFields.tsx'
import {ReviewInbox} from './ReviewInbox.tsx'
import {matchesReview, reviewEntry, type ReviewEntry, type ReviewFilter} from './review-model.ts'
import {reviewHash, reviewRoute, workspaceHash} from './workspace-link.ts'
import {unassigned as unassignedMentions} from './position-data.ts'
import { FactEditor } from './FactEditor.tsx'
import {TaskPanel} from './TaskPanel.tsx'
import {CrmFilters} from './CrmFilters.tsx'
import {callLabels as statusText,filterCards,filterCount,initialFilters,type Filters} from './crm-filters.ts'
import {columnKey,tableFields} from './position-fields.ts'

type Props = {
  phoneStatus:PhoneStatus,bans:ReadonlySet<string>,focusId?:string,showTasks?:boolean,
  help:()=>void,contactsPage:()=>void,
  view:View,setView:(v:View|'tasks')=>void,
  campaign:Campaign, contacts:Contact[], calls:Call[],
  openCall:(id:string,ms?:number)=>void, refresh:()=>void,editStages:()=>void,editFields?:()=>void
}
type View = Exclude<CrmView, 'tasks'>

// Navigation state stays in memory. Only explicitly saved filters persist.
const shortlists = new Map<string, Selection[]>()
const reviewModes = new Map<string, ReviewFilter>()
function subscribeRoute(update: () => void) {
  window.addEventListener('hashchange', update)
  return () => window.removeEventListener('hashchange', update)
}
const readHash = () => location.hash
const views=new Map<string,{filters:Filters,columns?:string[]}>()
const lotCount=(cards:Card[])=>cards.reduce((n,c)=>n+(c.result?.items.length||1),0)
const hasRows=(c:Card,campaign:Campaign)=>!!c.result &&
  (!!c.result.items.length || !(c.call?.schema?.fields??campaign.config.fields).some(f=>f.scope==='item'))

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
  if(p?.nextAction==='manager_review' && c.result?.action!=='manager_review')return 'Следующий звонок не запланирован.'
  return c.result?.reason
}
function exportCards(cards:Card[],campaign:Campaign,format:'csv'|'json',view:View){
  download(serializeCards(cards,campaign,format),format,view)
}
function download(body:string,format:'csv'|'json',view:View|'columns'){
  const link=document.createElement('a')
  link.download='funnel-'+view+'-'+new Date().toISOString().slice(0,10)+'.'+format
  link.href=URL.createObjectURL(new Blob([body],{type:format==='csv'?'text/csv;charset=utf-8':'application/json'}))
  link.click()
  setTimeout(()=>URL.revokeObjectURL(link.href),1000)
}

export default function Funnel({phoneStatus,bans,focusId,showTasks,help,contactsPage,view,setView,campaign,contacts,calls,openCall,refresh,editStages,editFields}:Props){
  const [preferences,setPreferences]=useState(()=>!focusId&&views.get(campaign.id)||{filters:initialFilters,columns:undefined})
  const {filters,columns}=preferences
  function remember(next:typeof preferences){
    views.set(campaign.id,next)
    setPreferences(next)
  }
  const [mode, setMode] = useState<ReviewFilter>(() => reviewModes.get(campaign.id) ?? 'all')
  const route = reviewRoute(useSyncExternalStore(subscribeRoute, readHash))
  const linked = route?.campaignId === campaign.id ? route.key : undefined
  function selectReview(key: string | null) {
    const hash = key ? reviewHash(campaign.id, key) : workspaceHash('results', 'review', campaign.id)
    if (linked) location.replace(hash)
    else if (hash !== location.hash) location.hash = hash
  }
  function changeMode(next: ReviewFilter) {
    reviewModes.set(campaign.id, next)
    setMode(next)
    if (linked) selectReview(null)
  }
  const [edit,setEdit]=useState<Edit|null>(null)
  const activeCall=edit&&contacts.some(p=>p.id===edit.call.contactId&&p.lastCallId===edit.call.id)
    ?calls.find(call=>call.id===edit.call.id):undefined
  const {fields,phone}=campaign.config
  const all=useMemo(()=>cardsFor(contacts,calls),[contacts,calls])
  const [selection, setSelection] = useState(() => shortlists.get(campaign.id))
  const [compareOpen, setCompareOpen] = useState(false)
  const selected = useMemo(() => selection && availablePositions(selection, all), [selection, all])
  useEffect(() => {
    if (selected && selection && selected.length !== selection.length) {
      shortlists.set(campaign.id, selected)
      setSelection(selected)
      if (!selected.length) setCompareOpen(false)
    }
  }, [campaign.id, selected, selection])
  const comparable = all.some(card => card.result?.items.length)
  function choose(next?: Selection[]) {
    if (next) shortlists.set(campaign.id,next)
    else shortlists.delete(campaign.id)
    setSelection(next)
    if (!next?.length) setCompareOpen(false)
  }
  function togglePosition(target: Selection) {
    choose(changeSelection(selected ?? [],target))
  }
  const blocked=useMemo(()=>refusalCards(all,calls),[all,calls])
  const available=useMemo(()=>tableFields(fields,[...all,...blocked]),[fields,all,blocked])
  const picked=columns?.filter(key=>available.some(f=>columnKey(f)===key))
  const shown=picked?.length?picked:defaultColumns(available)
  const visibleFields=shown.map(key=>available.find(f=>columnKey(f)===key)!)
  const cards=useMemo(()=>filterCards(all,campaign,filters),[all,campaign,filters])
  const refusals=useMemo(()=>filterCards(blocked,campaign,filters),[blocked,campaign,filters])
  const taskId=view==='review'?focusId:undefined
  // A task opens the full contact, including positions excluded by the
  // current search. The previous selection remains intact on return.
  const review = useMemo(() => taskId ? all.filter(c => c.contact?.id === taskId) :
    cards.filter(card => !!card.result), [all, cards, taskId])
  const entries = useMemo(() => view === 'review' ? review.map(card => reviewEntry(card, fields)) : [],
    [view, review, fields])
  const filtered = taskId ? entries : entries.filter(row => matchesReview(row, mode))
  const outside = linked && !filtered.some(row => row.card.key === linked)
    ? all.find(c => c.key === linked && !!c.result) : undefined
  const lots=cards.filter(c=>hasRows(c,campaign))
  const visible=view==='refusals'?refusals:view==='review'?filtered.map(row=>row.card):view==='table'?lots:cards
  const total=view==='refusals'?blocked.length:view==='review'?all.filter(card => !!card.result).length:
    view==='table'?lotCount(all.filter(c=>hasRows(c,campaign))):all.length
  const searching=!!filters.query.trim()||!!filterCount(filters)
  const noMatches=!taskId&&searching&&total>0
  const count=view==='table'?lotCount(lots):visible.length
  const tasks = useMemo(() => workPlan(campaign, contacts, calls, bans, Date.now()), [campaign, contacts, calls, bans])
  const section = showTasks ? 'tasks' : view
  const counts = {
    board: cards.length, table: lotCount(lots), review: taskId ? cards.filter(card => !!card.result).length : review.length,
    tasks: tasks.filter(item => item.owner === 'manager').length, refusals: refusals.length
  }
  const header = <CrmHeader current={section} key={section} counts={counts} exportCount={count}
    tasksAvailable={!!contacts.length} open={setView} help={help}
    allowExport={!taskId && !showTasks && !!(all.length || blocked.length)}
    download={format => format === 'columns'
      ? download(serializeTable(visible,campaign,visibleFields),'csv','columns')
      : exportCards(visible,campaign,format,view)}>
    {section === 'table' && comparable && <button type="button"
      className="btn small crm-comp" aria-pressed={!!selected} onClick={()=>choose(selected ? undefined : [])}>
      {selected ? <X size={15}/> : <Columns2 size={15}/>} {selected?'Отменить':'Сравнить'}
    </button>}
  </CrmHeader>
  if (showTasks) return <div className="fn-root stack">
    {header}
    <TaskPanel campaign={campaign} contacts={contacts} calls={calls} items={tasks} phoneStatus={phoneStatus}
      bans={bans} openCall={openCall} refresh={refresh}/>
  </div>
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
  function detail(c: Card, entry?: ReviewEntry) {
      const proof=c.result?.evidence?.refusal??c.result?.evidence?.declined
      const status=c.contact?.status ?? c.call?.status
      const latest=c.attempt??c.call
      const why=reviewReason(c,campaign)
      const schema=c.call?.schema?.fields??fields
      const opened = !!entry && !!c.result
      const unattached=opened?unassignedMentions(c.call,schema):[]
      return <article className={'panel fn-list'+(view==='review'?' pos-review':'')} key={c.key}>
        <div className="fn-details">
          <div className="fn-bar">{identity(c)}
            <div className="fn-links">
              {journal(c,proof?.ms)}
            </div>
          </div>
          <div className="fn-tags">
            {view==='refusals' && c.result && <span className="fn-status fn-stop">{refusalText[c.result.refusal]}</span>}
            {c.result?.conversationDeclined&&<span className="fn-status">Отказ от разговора · автоповтор снят</span>}
            {status && <span>{statusText[status]}</span>}
            <span>{stageLabel(campaign,c.result,c.contact)}</span>
            {latest && <span>{showDate(latest.started,phone.timezone)}</span>}
          </div>
          {opened && <div className="rv-status" data-error={c.call?.analysis?.status==='failed'}>
            {c.call?.analysisProgress ? 'Идёт анализ разговора' : c.call?.edited ? 'В карточку внесены правки' :
              c.call?.analysis?.localBackup ? 'Данные восстановлены из расшифровки' :
              c.call?.analysis?.status==='failed' ? 'Разбор прерван' :
              c.call?.analysis?.status==='completed' ? 'Авторазбор завершён' : 'Нет сведений об авторазборе'}
            {!!c.result?.items.length && <span>Позиций · {c.result.items.length}</span>}
          </div>}
          {opened&&why?<details className="fn-reason"><summary>Основание результата</summary><p>{why}</p></details>:
            (view==='refusals'?c.result?.reason:why)&&<p>{view==='refusals'?c.result?.reason:why}</p>}
          {proof?.quote && origin(c,proof,'«'+proof.quote+'»')}
          {proof?.related?.map(q=><div key={q.ms}>{origin(c,{...q,value:null},'«'+q.quote+'»')}</div>)}
          {scheduled(c)}
          {opened && c.call && !c.call.edited && <>
            {c.call.analysis?.priceCandidates?.map(p=>
              <button type="button" className="pos-price-review" key={p.ms} onClick={()=>openCall(c.call!.id,p.ms)}>
                Вариант из записи · {p.rubles.toLocaleString('ru-RU')} ₽/т · возможная цена
              </button>)}
            {c.call.analysis?.gapPriceConflicts?.map(g=>
              <button type="button" className="pos-price-review" key={g.ms} onClick={()=>openCall(c.call!.id,g.ms)}>
                В записи есть две версии цены
              </button>)}
          </>}
        </div>
        {opened&&entry&&c.result&&<ReviewFields groups={entry.groups} card={c} result={c.result} schema={schema} edit={setEdit} openCall={openCall}/>}
        {view==='review'&&!!unattached.length&&c.call&&<section className="pos-unattached">
          <h4>Без привязки к партии</h4>
          <p>В разговоре не удалось однозначно связать эти слова с позицией.</p>
          {unattached.map((m,i)=><button key={i} onClick={()=>openCall(c.call!.id,m.ms)}>
            <b>{m.label}</b><span>«{m.quote}»</span><small>{timestamp(m.ms)} ↗</small>
          </button>)}
        </section>}
      </article>
    }
  return <div className="fn-root stack">
    {header}
    {taskId && <div className="history-scope"><span>Карточка контакта</span>
      <button type="button" onClick={()=>setView('tasks')}><ChevronLeft size={15}/>К задачам</button></div>}
    {!taskId&&(all.length>0||blocked.length>0||searching)&&<CrmFilters value={filters} change={next=>remember({...preferences,filters:next})}
      campaign={campaign} fields={available} count={count} total={total}
      positionCards={view==='table'?all:undefined} picked={picked} editFields={editFields}
      columns={view==='table'&&available.length?shown:undefined} setColumns={next=>remember({...preferences,columns:next})}/>}

    {view==='board'&&<Kanban campaign={campaign} cards={cards} contacts={contacts} phone={phoneStatus}
      contactsPage={contactsPage} inspect={key=>selectReview(key)} editStages={editStages} openCall={openCall} refresh={refresh} bans={bans} focusId={focusId} searching={searching}/>}
    {view==='table' && comparable && selected && <div className="crm-pick">
      <span role="status">{selected.length===3?'Выбрано 3 из 3':selected.length<2?'Выберите 2–3 позиции':'Выбрано позиций · '+selected.length}</span>
      <button className="btn small primary" disabled={selected.length<2} onClick={()=>setCompareOpen(true)}>Сравнить ({selected.length})</button>
      <button type="button" className="iconbtn" aria-label="Закрыть сравнение и снять выделение" onClick={()=>choose()}><X size={16}/></button>
    </div>}
    {view==='table' && compareOpen && !!selected?.length && <CompareOffers cards={all} fields={fields} selected={selected}
      remove={togglePosition} openCall={openCall} close={()=>setCompareOpen(false)}/>}
    {view==='table' && <div className="panel fn-list">{visible.length>0&&
      <Positions comparing={selected} togglePosition={togglePosition} cards={visible} fields={fields} visible={visibleFields} openCall={openCall} edit={setEdit} caption={stepLabel}
        details={c=><>
          {c.company&&c.phone&&<span>{c.phone}</span>}
          {origin(c,manualStage(c.contact)?undefined:c.result?.evidence?.stage,stageLabel(campaign,c.result,c.contact))}
          {scheduled(c)}
          {c.attempt&&c.attempt.id!==c.call?.id&&<button className="fn-link" onClick={()=>openCall(c.attempt!.id)}>К попытке <ArrowUpRight size={14}/></button>}
        </>}/>}
     {!visible.length&&<div className="fn-blank"><Table2 size={24}/><h3>{noMatches?'Ничего не найдено':'Пока нет позиций'}</h3>
       <p>{noMatches?'Измените условия или сбросьте фильтры.':'Здесь появятся данные из разговоров по полям кампании.'}</p></div>}
    </div>}
    {!visible.length&&(view==='review'&&!entries.length&&!linked||view==='refusals')&&<div className="fn-blank panel" key={view}>
     {view==='review'?<ListChecks size={25}/>:<PhoneOff size={25}/>}
     <h3>{taskId?'Карточка недоступна':noMatches?'Ничего не найдено':view==='review'?'Пока нет разборов':'Отказов пока нет'}</h3>
     <p>{taskId?'Вернитесь к актуальному списку задач.':noMatches?'Измените условия или сбросьте фильтры.':view==='review'?
       'После звонка здесь появятся результаты автоматического разбора, цитаты и метки времени.':
       'Здесь появятся запреты на звонки и нецелевые контакты. Временные отказы видны в «Разборах».'}</p>
    </div>}
    {view === 'refusals' && visible.map(c => detail(c))}
    {taskId && filtered[0] && detail(filtered[0].card, filtered[0])}
    {view === 'review' && !taskId && (!!entries.length || !!linked) && <ReviewInbox
      entries={entries} filtered={filtered} mode={mode} setMode={changeMode} zone={phone.timezone}
      linked={linked} select={selectReview} outside={outside && reviewEntry(outside, fields)}
      detail={entry => detail(entry.card, entry)}/>}
    {edit && <FactEditor edit={edit} live={activeCall} refresh={refresh} close={()=>setEdit(null)} success={()=>{setEdit(null);refresh()}} openCall={openCall}/>}
  </div>
}

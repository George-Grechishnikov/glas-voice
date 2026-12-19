import {recognitionConflicts} from '../shared.ts'
import { useEffect, useId, useRef, useState, useSyncExternalStore } from 'react'
import { Archive, ArrowUpRight, AudioLines, CalendarDays, ChartNoAxesColumn, Check, ChevronLeft, ChevronRight, CircleHelp, Clock3, FileText,
  Headphones, Link2, PhoneCall, PhoneMissed, Search, Timer, Wrench, X } from 'lucide-react'
import type { Call, Campaign, Fact, Field, Item, Mention, ToolLog, Contact } from '../shared.ts'
import {isCampaignVoice,profileName as profile} from '../shared.ts'
import {Conversation,LocalReview,Reanalyze,Recording,type TranscriptView} from './Conversation.tsx'
import {positionLabel} from './Positions.tsx'
import {indicators,projectedMentions,sourceClip,unassigned} from './position-data.ts'
import {compareReadings} from '../server/analysis-language.ts'
import {actionText} from './activity.ts'
import {api,err} from './ui.tsx'
import './journal.css'

type Props={refresh:()=>Promise<void>,contacts:Contact[],campaign:Campaign,calls:Call[],selected:string,at?:number,focusCall?:boolean,select:(id:string,ms?:number)=>void}
const narrowScreen=()=>window.matchMedia('(max-width: 800px)')
function subscribeWidth(notify:()=>void){
  const media=narrowScreen()
  media.addEventListener('change',notify)
  return ()=>media.removeEventListener('change',notify)
}
const isMobile=()=>narrowScreen().matches
const statuses = {
  queued:'В очереди',dialing:'Набор номера',ringing:'Вызов',answered:'Ответили',
  busy:'Занято',no_answer:'Без ответа',rejected:'Вызов отклонён',failed:'Ошибка'
}
const endReasons:Record<string,string> = {
  gigaam_unavailable:'GigaAM-v4 недоступен на Mac',gigaam_error:'Ошибка распознавания GigaAM-v4',
  gigachat_unavailable:'GigaChat Pro недоступен',gigachat_failed:'Ошибка ответа GigaChat Pro',
  giga_route_conflict:'Несовместимые настройки теста GigaChat',
  yandex_dialog_unavailable:'YandexGPT недоступен',yandex_dialog_failed:'Ошибка ответа YandexGPT',
  speechkit_unavailable:'Распознавание SpeechKit недоступно',speechkit_error:'Ошибка распознавания SpeechKit',
  phone_closed:'Линия закрыта со стороны телефона',silence:'Тишина на линии',timeout:'Истекло время ожидания'
}
const duration=(ms:number)=>{
  const s=Math.floor(Math.max(0,ms)/1000)
  return [s>=3600?Math.floor(s/3600):null,Math.floor(s/60)%60,s%60]
    .filter(x=>x!=null).map(x=>String(x).padStart(2,'0')).join(':')
}
const pretty=(n:number,digits=1)=>n.toLocaleString('ru-RU',{maximumFractionDigits:digits})
const samples=(raw:unknown):number[]=>Array.isArray(raw)?raw.filter(x=>typeof x==='number' && Number.isFinite(x) && x>=0):[]
const count=(n:number,one:string,two:string,many:string)=>n+' '+(
  n%100>=11 && n%100<=14?many:n%10===1?one:n%10>=2 && n%10<=4?two:many)
const heading=(c:Call)=>c.company || profile(c.profile) || c.phone || 'Звонок'
const day=(iso:string,zone:string,opts:Intl.DateTimeFormatOptions)=>{
  try {return new Intl.DateTimeFormat('ru-RU',{timeZone:zone,...opts}).format(new Date(iso))}
  catch {return iso}
}
const titleDate=(iso:string,zone:string)=>day(iso,zone,{day:'numeric',month:'long',year:'numeric'})
const time=(iso:string,zone:string,seconds=false)=>day(iso,zone,{hour:'2-digit',minute:'2-digit',second:seconds?'2-digit':undefined})
const asText=(value:Fact['value'])=>value==null?'—':typeof value==='boolean'?value?'Да':'Нет':String(value)
const safeJSON=(obj:unknown)=>JSON.stringify(obj,(key,value)=>
  /pass(word)?|authorization|cookie|secret|token|api[-_]?key|credential|пароль/iu.test(key)
  || typeof value==='string' && /(?:bearer\s+|sk-[\w-]{12,})/iu.test(value) ? '•••' : value,2)

function distribution(values:number[]){
  const sorted=[...values].sort((a,b)=>a-b)
  const n=sorted.length
  if(!n) return null
  return {
    median:(sorted[Math.floor((n-1)/2)]+sorted[Math.floor(n/2)])/2,
    p90:sorted[Math.ceil(.9*n)-1],
    max:sorted[n-1],
    n
  }
}

// Keep both ends of a measurement consistent. Older calls may have only
// packet timing or only a timestamp from the end-of-speech detector.
const splitTiming=(m:Call['metrics'])=>'ordinaryVoiceMs' in m||'toolVoiceMs' in m
const delaySeries=[
  {key:'ordinaryVoiceMs',label:'От конца речи до первого звука без внешних запросов',speech:true,audible:true,after:null},
  {key:'audibleSinceSpeechMs',label:'От конца речи до первого звука',speech:true,audible:true,after:'audibleAfterVadMs'},
  {key:'sinceSpeechMs',label:'От конца речи до первого аудиопакета',speech:true,audible:false,after:'latenciesMs'},
  {key:'audibleAfterVadMs',label:'От сигнала детектора до первого звука',speech:false,audible:true,after:null},
  {key:'latenciesMs',label:'От сигнала детектора до начала аудио',speech:false,audible:false,after:null}
] as const
function responseTiming(m:Call['metrics']){
  // An empty ordinary series can mean every measured answer needed a tool.
  // Never substitute the combined series for this category.
  const split=splitTiming(m)
  for(const series of delaySeries){
    if(split!==(series.key==='ordinaryVoiceMs'))continue
    const values=samples(m[series.key])
    const stats=distribution(values)
    if(stats)return {series,values,stats}
  }
}

function Delays({values,maximum,label}:{values:number[],maximum:number,label:string}){
  // HTML owns the responsive layout and hit area. Only the measured part of
  // each column is painted, so the numbers and axes never stretch like an SVG.
  const [picked,setPicked]=useState<number|null>(null)
  const [tab,setTab]=useState(0)
  const items=useRef<Array<HTMLButtonElement|null>>([])
  const plotHelp=useId()
  const step=maximum<=1000?50:maximum<=2000?100:250
  const tick=Math.max(step,Math.ceil(maximum/(4*step))*step)
  const top=tick*4
  function move(i:number,key:string){
    const target=key==='Home'?0:key==='End'?values.length-1:
      key==='ArrowLeft'?i-1:key==='ArrowRight'?i+1:null
    if(target==null) return false
    items.current[Math.max(0,Math.min(target,values.length-1))]?.focus()
    return true
  }
  return <div className="jr-plot" role="group" aria-label={label+' в порядке ответов'} aria-describedby={plotHelp}>
    <span className="jr-visually-hidden" id={plotHelp}>Выбирайте ответ стрелками влево и вправо. Для первого и последнего используйте Home и End.</span>
    <div className="jr-plot-inner" style={{minWidth:42+values.length*27}}>
      <div className="jr-bars">
        {[0,1,2,3,4].map(t=><div key={t} aria-hidden="true" className="jr-axis" style={{bottom:t*25+'%'}}>
          <span>{pretty(t*tick/1000,2)} с</span>
        </div>)}
        {values.map((n,i)=>{
          const active=picked===i
          const position=(i+.5)/values.length*100
          return <button key={i} className="jr-bar" type="button" ref={node=>{items.current[i]=node}}
            aria-label={'Ответ '+(i+1)+' из '+values.length+', '+pretty(n)+' мс. '+label}
            data-pick={active} tabIndex={i===Math.min(tab,values.length-1)?0:-1}
            onKeyDown={e=>{
              if(e.key==='Escape')setPicked(null)
              if(move(i,e.key)) e.preventDefault()
            }}
            onFocus={()=>{setPicked(i);setTab(i)}} onBlur={()=>setPicked(null)}
            onPointerEnter={e=>{if(e.pointerType==='mouse')setPicked(i)}}
            onPointerLeave={e=>{if(e.pointerType==='mouse' && document.activeElement!==e.currentTarget)setPicked(null)}}
            onClick={()=>{setPicked(i);setTab(i)}}>
            <span className="jr-column" style={{height:100*n/top+'%'}} aria-hidden="true">
              <svg width="100%" height="100%" focusable="false" style={{animationDelay:Math.min(i,8)*28+'ms'}}>
                <rect width="100%" height="100%"/>
              </svg>
              <span className="jr-reading" style={{animationDelay:160+Math.min(i,8)*28+'ms'}}>{pretty(n/1000,3)}</span>
            </span>
            <span aria-hidden="true" className="jr-sequence">{i+1}</span>
            {active && <span aria-hidden="true" className="jr-tooltip" style={{
              bottom:'calc('+100*n/top+'% + 6px)',
              transform:'translateX(-'+(position<28?10:position>72?90:50)+'%)'
            }}>№ {i+1} · {pretty(n)} мс</span>}
          </button>
        })}
      </div>
    </div>
  </div>
}

function Metrics({call}:{call:Call}){
  const m=call.metrics
  const timing=responseTiming(m), flush=samples(m.flushMs ?? m.flushTimesMs)
  const stats=timing?.stats
  const split=splitTiming(m)
  const barge=distribution(samples(m.bargeClearMs))
  const after=timing?.series.after?distribution(samples(m[timing.series.after])):null
  const interrupted=typeof m.interruptions==='number'?m.interruptions:null
  if(!stats && !split && !barge && interrupted==null && !flush.length) return null
  return <section className="jr-section jr-metrics">
    <div className="jr-line">
      <h3><Timer size={17}/>{timing?.series.label??(split?'Ответы без внешних запросов':'Перебивания')}</h3>
      {stats && <span className="jr-caption">{count(stats.n,'замер','замера','замеров')}</span>}
    </div>
    {split&&!stats&&<p className="jr-explain">Нет замеров для ответов без внешних запросов.</p>}
    {timing && <p className="jr-explain">{timing.series.speech
      ?'Отсчёт идёт от предполагаемого конца фразы собеседника. Пауза на определение конца речи включена. '
      :'В этом звонке отсчёт начинается после того, как детектор подтвердил конец речи. Ожидание паузы исключено. '}
      {timing.series.audible?'Первый звук определяем по кадру громче −40 дБFS. ':'Начало аудио может включать тишину. '}
      {split?'Замер заканчивается на АТС. Задержка до телефона в него не входит.':'Измеряем на сервере, без доставки до телефона.'}</p>}
    <div className="jr-numbers">
      {stats && <div><span>Медиана</span><strong>{pretty(stats.median/1000,3)} <small>с</small></strong></div>}
      {stats && <div><span>P90</span><strong>{pretty(stats.p90/1000,3)} <small>с</small></strong></div>}
      {interrupted!=null && <div><span>Перебивания</span><strong>{interrupted}</strong></div>}
      {barge?<div><span>Макс. до сброса на АТС</span><strong>{pretty(barge.max)} <small>мс</small></strong></div>
       :!!flush.length && <div><span>Макс. сброс</span><strong>{pretty(Math.max(...flush))} <small>мс</small></strong></div>}
    </div>
    {timing?.series.key==='ordinaryVoiceMs'&&<p className="jr-explain">
      <strong>{timing.stats.p90<=2000?'Порог P90 соблюдён':'Порог P90 превышен'}</strong>
      {' · до 2 с — '+timing.values.filter(v=>v<=2000).length+' из '+timing.stats.n}
      {' · до 1,5 с — '+timing.values.filter(v=>v<=1500).length+' из '+timing.stats.n}
      {samples(m.clarificationMs).length>0?' · переспросы считаются отдельно':''}
    </p>}
    {timing && <Delays label={timing.series.label} values={timing.values} maximum={timing.stats.max}/>}
    {after&&<p className="jr-explain">После сигнала детектора до {timing?.series.audible?'первого звука':'первого аудиопакета'} прошло {pretty(after.median/1000,3)} с по медиане. P90 — {pretty(after.p90/1000,3)} с · {count(after.n,'замер','замера','замеров')}.</p>}
    {(stats||barge||flush.length>0||interrupted!=null)&&<details className="jr-definitions">
      <summary><CircleHelp size={15}/>Как читать показатели<ChevronRight size={14}/></summary>
      {stats && <>
        <p>Столбцы идут в порядке ответов. Выберите столбец, чтобы увидеть время в миллисекундах.</p>
        <p>Медиана — середина упорядоченных замеров ({pretty(stats.median)} мс). Для чётного числа берём среднее двух центральных значений.</p>
        <p>P90 — время, за которое начались как минимум 90% измеренных ответов ({pretty(stats.p90)} мс).</p>
      </>}
      {barge&&<p>Время до сброса отсчитываем от начала перебивания до подтверждения очистки очереди на АТС. На телефоне звук может остановиться позже.</p>}
      {!!flush.length && <p>Сброс очереди после сигнала о начале речи занял {flush.map(ms=>pretty(ms)).join(', ')} мс. Это время обработки на сервере и АТС.</p>}
      {interrupted!=null && <p>Перебивания учитываются при прерывании воспроизведения. Намерение собеседника по этим событиям определить нельзя.</p>}
    </details>}
  </section>
}

function Compare({calls,zone,current,select}:{calls:Call[],zone:string,current:string,select:Props['select']}){
  const dialog=useRef<HTMLDialogElement>(null)
  const title=useId()
  const measured=calls.flatMap(call=>{
    const timing=responseTiming(call.metrics)
    return timing?[{call,key:timing.series.key,...timing.stats}]:[]
  })
  if(measured.length<2) return null
  const groups=delaySeries.flatMap(series=>{
    const rows=measured.filter(row=>row.key===series.key)
    return rows.length?[{series,rows,max:rows.reduce((v,row)=>Math.max(v,row.median),0)}]:[]
  })
  return <>
    <button className="jr-compare-trigger" type="button" onClick={()=>dialog.current?.showModal()} aria-haspopup="dialog">
      <ChartNoAxesColumn size={15}/>Сравнить
    </button>
    <dialog ref={dialog} className="jr-compare" aria-labelledby={title}
      onClick={e=>{if(e.target===e.currentTarget)dialog.current?.close()}}>
      <div className="jr-compare-in">
        <div className="jr-line"><h2 id={title}>Сравнение звонков</h2>
          <button type="button" className="jr-dismiss" onClick={()=>dialog.current?.close()} aria-label="Закрыть сравнение"><X size={19}/></button>
        </div>
        <p className="jr-explain">Доставка звука до телефона в замер не входит. {groups.length>1&&'Сравнивайте полосы внутри одной группы. Состав ответов и границы замера могут различаться.'}</p>
        {groups.map(({series,rows,max})=><section key={series.key} aria-label={series.label}>
        <h3>{series.label}</h3>
        <p className="jr-explain">{series.key==='ordinaryVoiceMs'?'Замер на АТС. ':'Замер на сервере. '}{series.speech?'С учётом паузы на определение конца речи. ':'Без паузы на определение конца речи. '}{series.audible?'Порог звука −40 дБFS.':'Начало аудио может включать тишину.'}</p>
        <div className="jr-vs-head" aria-hidden="true"><span>Звонок</span><span>Медиана</span><span>С замером</span></div>
        <div className="jr-vs-body">{rows.map(({call,median,n})=>{
          const total=call.metrics.replies
          const replies=typeof total==='number' && total>=n && Number.isInteger(total)?n+' из '+total:String(n)
          const when=day(call.started,zone,{day:'numeric',month:'short',hour:'2-digit',minute:'2-digit'})
          return <button key={call.id} type="button" className="jr-vs-row" aria-current={current===call.id}
            aria-label={heading(call)+', '+when+'. Медиана '+pretty(median)+' мс. Ответов с замером '+replies+'. Открыть звонок'}
            onClick={()=>{dialog.current?.close();select(call.id)}}>
              <span className="jr-vs-name"><b>{heading(call)}</b><small>{when}</small></span>
              <span className="jr-vs-measure"><b>{pretty(median)} мс</b>
                {rows.length>1&&<span className="jr-meter"><span style={{width:(max?100*median/max:0)+'%'}}/></span>}</span>
              <span className="jr-vs-count">{replies}<ChevronRight size={15}/></span>
            </button>
        })}</div>
        </section>)}
        <p className="jr-explain">В последнем столбце — число ответов с замером. Общее число начатых ответов указано, когда оно сохранилось в журнале.</p>
      </div>
    </dialog>
  </>
}

function toolDomId(id:string){return 'jr-tool-'+encodeURIComponent(id)}
function Tools({logs,zone}:{logs:ToolLog[],zone:string}){
  return <section className="jr-section"><h3><Wrench size={17}/>Запросы к инструментам</h3>
    {logs.map(log=><details className="jr-tool" key={log.id} id={toolDomId(log.id)}>
      <summary><ChevronRight size={15}/><b>{log.name}</b>
        <span className="jr-caption">{time(log.at,zone,true)}</span>
        <span className={'jr-badge'+(log.ok?'':' jr-alert')}>{log.ok?<Check size={13}/>:<X size={13}/>}{log.status || 'Ошибка'}</span>
      </summary>
      <dl className="jr-dl">
        <div><dt>ID вызова</dt><dd>{log.id}</dd></div>
        {log.confirmationId && <div><dt>Подтверждение</dt><dd>{log.confirmationId}</dd></div>}
        {log.idempotencyKey && <div><dt>Ключ операции</dt><dd>{log.idempotencyKey}</dd></div>}
      </dl>
      {log.error && <p className="jr-problem">{log.error}</p>}
      <h4>Аргументы</h4><pre>{safeJSON(log.args)}</pre>
      {log.result!=null && <><h4>Ответ</h4><pre>{safeJSON(log.result)}</pre></>}
    </details>)}
  </section>
}

type Seek=(ms:number,view?:TranscriptView)=>void
function sourceView(call:Call,ms?:number):TranscriptView{
  if(ms!=null&&!call.transcript.some(l=>l.source!=='local'&&l.ms===ms)){
    if(call.transcriptState?.secondPass?.some(l=>l.ms===ms)||call.transcript.some(l=>l.source==='local'&&l.ms===ms))return 'local'
    const gap=call.transcriptState?.gaps.find(g=>!g.reviewed&&g.ms===ms)
    if(gap)return gap.acoustic&&!gap.proposal?'noise':'gaps'
  }
  return 'lines'
}
function Readings({call,seek,fields}:{call:Call,seek:Seek,fields:Field[]}){
  const differences=compareReadings(call)
  const conflicts=recognitionConflicts(call)
  const mentions=projectedMentions(call)
  const statuses={replaced:'Исправлено позже',stated:'Со слов собеседника',unclear:'Неясно'}
  const schema=new Map(fields.map(f=>[f.id,f]))
  const items=call.result?.items??[]
  const groups=new Map(items.map((item,i)=>[item.itemId,{title:positionLabel(item,i),quotes:[] as Mention[]}]))
  const shared={title:'По контакту',quotes:[] as Mention[]}
  const unassigned={title:'Без привязки к партии',quotes:[] as Mention[]}
  for(const m of [...mentions].sort((a,b)=>a.ms-b.ms)){
    // Older receipts omitted itemId. Explicit null always means unassigned.
    const id=m.itemId===undefined&&items.length===1?items[0].itemId:m.itemId
    const group=schema.get(m.field)?.scope==='contact'?shared:(id&&groups.get(id))||unassigned
    group.quotes.push(m)
  }
  return <>
    {(!!differences.length||!!conflicts.length)&&<div className="jr-readings">
      <h4>Сверить по записи</h4>
      {conflicts.map(({ms,raw,normalized,source},i)=><div className="jr-difference" key={'asr-'+i}>
        <b>{source==='speechkit_late'?'Распознаватели по-разному услышали число':'Разные варианты числа'}</b>
        <p><button type="button" className="jr-jump" onClick={()=>seek(ms)}>{duration(ms)}</button><span>{source==='speechkit_late'?'SpeechKit · поздний ответ':'Словами'} · «{raw}»</span></p>
        <p><button type="button" className="jr-jump" onClick={()=>seek(ms)}>{duration(ms)}</button><span>{source==='speechkit_late'?'Во время разговора':'Цифрами'} · «{normalized}»</span></p>
      </div>)}
      {differences.map(({label,live,ms,local},i)=><div className="jr-difference" key={i}>
        <b>{label}</b>
        <p><button type="button" className="jr-jump" onClick={()=>seek(ms)}>{duration(ms)}</button><span>В звонке · «{live}»</span></p>
        <p><button type="button" className="jr-jump" onClick={()=>seek(local.ms,'local')}>{duration(local.ms)}</button><span>На Mac · черновик · «{local.text}»</span></p>
      </div>)}
    </div>}
    {!!mentions.length&&<details className="jr-alternate">
      <summary>История упоминаний · {mentions.length}</summary>
      <p className="jr-explain">В истории есть черновики и исправления. Нажмите на время, чтобы прослушать исходную реплику.</p>
      {[...groups.values(),shared,unassigned].filter(group=>group.quotes.length).map(({title,quotes})=>
        <section className="jr-readings" key={title}>
          <h4>{title}</h4>
          {quotes.map((m,i)=><div className="jr-audit-row" key={i}>
            <button type="button" className="jr-jump" onClick={()=>seek(m.ms,m.source==='local'?'local':'lines')}>{duration(m.ms)}</button>
            <div><b>{schema.get(m.field)?.label??m.field}</b><span> · {m.source==='local'?'На Mac · черновик':statuses[m.status]}</span><p>«{m.quote}»</p>{m.reason&&<p>{m.reason}</p>}</div>
          </div>)}
        </section>)}
    </details>}
  </>
}

function ReplaySummary(props:{campaign:Campaign,call:Call,seek:Seek,openTool:(id:string)=>void}){
  const [preview,setPreview]=useState<Pick<Call,'analysis'|'result'>>()
  const [pending,setPending]=useState(false)
  const [error,setError]=useState('')
  const {call}=props
  const canReplay=call.giga&&call.source==='platform'&&call.ended&&call.status==='answered'&&
    call.result?.refusal==='active'&&call.transcript.length>0
  async function toggle(){
    if(preview){setPreview(undefined);return}
    if(pending)return
    setPending(true);setError('')
    try{
      const data=await api<Pick<Call,'analysis'|'result'>&{analysisAt:string|null}>('calls/'+call.id+'/preview')
      if(data.analysisAt!==(call.analysisAt??null))throw Error('Разговор изменился. Обновите журнал.')
      setPreview({analysis:data.analysis,result:data.result})
    }catch(e){setError(err(e))}finally{setPending(false)}
  }
  return <>
    {canReplay&&<div className="jr-local-review">
      <button type="button" className="btn small" disabled={pending} onClick={toggle} aria-pressed={!!preview}>
        {preview?'Показать сохранённый итог':pending?'Проверяем…':'Проверить без сохранения'}</button>
      {error?<p role="alert" className="jr-problem">{error}</p>:
       <p role="status">{preview?'Предпросмотр по текущей расшифровке. Карточка и очередь не изменены.':'Показан сохранённый итог звонка.'}</p>}
    </div>}
    <Evidence {...props} call={preview?{...call,...preview}:call}/>
  </>
}

function Evidence({campaign,call,seek,openTool}:{campaign:Campaign,call:Call,seek:Seek,openTool:(id:string)=>void}){
  const result=call.result
  if(!result) return null
  const schema=call.schema??campaign.config
  const facts:{label:string,proof:Fact,text?:string}[]=[]
  function add(label:string,proof?:Fact,text?:string){
    if(proof?.quote || proof?.toolCallId) facts.push({label,proof,text})
  }
  function collect(fields:Record<string,Fact>,item:Item|null,title?:string){
    const scope=item?'item':'contact'
    const definition=schema.fields.filter(f=>f.scope===scope)
    const rows=indicators(result,call,item,definition)
    for(const [id,proof] of Object.entries(fields)){
      const label=definition.find(f=>f.id===id)?.label??id
      add(title?title+' · '+label:label,proof,rows.find(r=>r.id===id&&r.kind==='saved')?.text)
    }
    const captured=rows.filter(r=>r.kind!=='empty')
    const missing=definition.filter(f=>f.required&&fields[f.id]?.value==null&&!captured.some(r=>r.id===f.id))
    return <>
     {!!captured.length&&<dl className="jr-facts">{captured.map(row=>{
       const proof=fields[row.id]
       // A comparison can point at the local recording slightly before
       // the actual statement. Keep the primary jump on the source words.
       const ms=row.field&&sourceView(call,row.ms)==='local'?
         row.clips.findLast(c=>sourceView(call,c.ms)==='lines')?.ms??row.ms:row.ms
       const isDraft=row.kind==='check'
       const value=<><b>{row.text}</b><small>{isDraft?'Черновик · ':''}{row.note}</small></>
       return <div key={row.id} className={isDraft?'jr-draft':''}>
        <dt>{row.label}</dt>
        <dd>{row.clips.length?<details className="jr-quotes">
          <summary title="Показать цитаты">{value}<ChevronRight size={14}/></summary>
          {row.clips.map((clip,i)=><div key={i}>
            <button type="button" className="jr-jump" onClick={()=>seek(clip.ms,sourceView(call,clip.ms))}>
              {duration(clip.ms)}</button> {clip.label} · «{clip.text}»
          </div>)}
          {proof?.readbackMs!=null&&!row.clips.some(c=>c.ms===proof.readbackMs)&&<button type="button" className="jr-jump" onClick={()=>seek(proof.readbackMs!)}>Сверка · {duration(proof.readbackMs)}</button>}
          {proof?.confirmedMs!=null&&!row.clips.some(c=>c.ms===proof.confirmedMs)&&<button type="button" className="jr-jump" onClick={()=>seek(proof.confirmedMs!)}>Подтверждение · {duration(proof.confirmedMs)}</button>}
        </details>:value}</dd>
        <dd>{ms!=null&&<button type="button" className="jr-jump" title={proof?.quote??row.clips.find(q=>q.ms===ms)?.text}
         aria-label={'К записи · '+row.label+' · '+duration(ms)} onClick={()=>seek(ms,sourceView(call,ms))}><Headphones size={14}/>{duration(ms)}</button>}
         {proof?.toolCallId&&<button type="button" className="jr-jump" onClick={()=>openTool(proof.toolCallId!)}>API <ArrowUpRight size={13}/></button>}</dd>
       </div>
     })}</dl>}
     {!!missing.length&&<p className="jr-missing">Нужно уточнить · {missing.map(f=>f.label).join(', ')}</p>}
    </>
  }
  const contact=collect(result.fields,null)
  const positions=result.items.map((item,i)=>{
    const title=positionLabel(item,i)
    return {id:item.itemId,title,rows:collect(item.fields,item,title)}
  })
  const loose=unassigned(call,schema.fields)
  add('Этап',result.evidence?.stage)
  add('Перезвон',result.evidence?.callback)
  add('Отказ',result.evidence?.refusal)
  add('Отказ от разговора',result.evidence?.declined,'Автоповтор снят')
  add('Повторное уточнение',result.evidence?.clarification)
  const stage=schema.stages.find(s=>s.id===result.stageId)
  const next=actionText[result.action]
  const zone=call.schema?.timezone??campaign.config.phone.timezone
  return <section className="jr-section"><h3><Link2 size={17}/>Результат и источники</h3>
    <div className="jr-finding">
     <dl className="jr-dl">
      <div><dt>Этап</dt><dd>{stage?.label||'Не определён'}</dd></div>
      <div><dt>Действие по итогам звонка</dt><dd>{next}</dd></div>
      {result.conversationDeclined&&<div><dt>Отказ от разговора</dt><dd>Автоповтор снят. Постоянного запрета нет.</dd></div>}
      {result.refusal!=='active'&&<div><dt>Причина отказа</dt><dd>{result.refusal==='refused_do_not_call'?'Не звонить':'Нецелевой'}</dd></div>}
      {result.callbackAt&&<div><dt>Запрошенное время</dt><dd>{new Date(result.callbackAt).toLocaleString('ru-RU',{timeZone:zone})} · {zone} · <a href="#phone/contacts">Открыть очередь</a></dd></div>}
     </dl>
     {contact}
     {positions.map(({id,title,rows})=><section className="jr-readings" key={id}>
       <h4>{title}</h4>
       {rows}
     </section>)}
     {!!loose.length&&<section className="jr-readings">
       <h4>Без привязки к партии</h4>
       {loose.map((m,i)=>{
        const other=result.items.flatMap((item,n)=>{
          const fact=item.fields[m.field]
          if(fact?.value==null||fact.ms==null||!fact.quote||fact.ms===m.ms)return []
          return [<button type="button" className="jr-jump" key={item.itemId} onClick={()=>seek(fact.ms!)}>
           {duration(fact.ms)} · Позиция {n+1} · «{fact.quote}»</button>]
        })
        return <div className="jr-audit-row" key={i}>
         <button type="button" className="jr-jump" onClick={()=>seek(m.ms)}>{duration(m.ms)}</button>
         <div><b>{m.label}</b><span> · уточнить</span><p>«{m.quote}»</p>
          {!!other.length&&<div className="jr-other"><span>Сравнить с другими репликами</span>{other}</div>}
         </div>
        </div>
       })}
     </section>}
     {result.reason && result.reason!==stage?.label && (call.analysis?.status==='completed'?
       <details className="jr-why"><summary>{result.action==='manager_review'?'Почему нужна проверка':'Как принято решение'}</summary><p>{result.reason}</p></details>:<p>{result.reason}</p>)}
    </div>
    <Readings call={call} fields={schema.fields} seek={seek}/>
    {!!facts.length&&<details className="jr-alternate"><summary>Цитаты к результату · {facts.length}</summary>
    {facts.map(({label,proof:f,text},i)=><div className="jr-proof" key={i}>
      <div><span>{label==='Этап'?'Основание этапа':label}</span>
        <b>{text??(label==='Этап'?schema.stages.find(s=>s.id===f.value)?.label??asText(f.value):label==='Отказ'?(f.value==='refused_do_not_call'?'Не звонить':'Нецелевой'):label==='Перезвон'&&result.callbackAt?new Date(result.callbackAt).toLocaleString('ru-RU',{timeZone:zone}):asText(f.value))}</b></div>
      {f.quote && <div className="jr-cite">
        {f.ms!=null && <button className="jr-jump" onClick={()=>seek(f.ms!)}>{duration(f.ms)}</button>}
        <span>«{f.quote}»</span>
        {f.related?.map((q,i)=><span key={i}><button className="jr-jump" onClick={()=>seek(q.ms)}>{sourceClip(call,q).label} · {duration(q.ms)}</button> «{q.quote}»</span>)}
        {f.readbackMs!=null && <button className="jr-jump" onClick={()=>seek(f.readbackMs!)}>Пересказ робота · {duration(f.readbackMs)}</button>}
        {f.confirmedMs!=null && <button className="jr-jump" onClick={()=>seek(f.confirmedMs!)}>Подтверждение · {duration(f.confirmedMs)}</button>}
      </div>}
      {f.toolCallId && <button className="jr-jump" onClick={()=>openTool(f.toolCallId!)}>API · {f.toolCallId}<ArrowUpRight size={13}/></button>}
    </div>)}</details>}
  </section>
}

function Session({call,campaign,at,select,refresh,latest,go,openTraining}:Pick<Props,'campaign'|'at'|'select'|'refresh'>&{call:Call,latest:boolean,go:(id:string,ms:number)=>void,openTraining:boolean}){
  const zone=call.schema?.timezone??campaign.config.phone.timezone
  type View='talk'|'summary'|'tools'|'metrics'
  const [view,setView]=useState<View>(()=>at!=null?'talk':call.source==='sip-lab'?'metrics':call.result?'summary':'talk')
  const tabs=[['talk','Разговор'],['summary','Итог'],['tools','API'],['metrics','Метрики']] as const
  const openTool=(id:string)=>{
    setView('tools')
    requestAnimationFrame(()=>{
     const target=document.getElementById(toolDomId(id))
     if(target instanceof HTMLDetailsElement){target.open=true;target.scrollIntoView({block:'nearest'})}
    })
  }
  const player=useRef<HTMLAudioElement>(null)
  const [position,setPosition]=useState(at)
  const [playing,setPlaying]=useState(false)
  const [transcriptView,openTranscript]=useState<TranscriptView>(()=>sourceView(call,at))
  const localAnalysis=call.analysis?.model==='local-evidence-v1'
  const archive=call.source==='sip-lab'
  const metrics=call.metrics
  const technical:[string,string][]=[]
  const gigaSpeechkit=!!call.gigaSpeechkit,giga=gigaSpeechkit||!!call.giga
  const localRescue=Array.isArray(metrics.localSttTurns)
  const backup=gigaSpeechkit?'GigaAM-v4':'Whisper'
  // The endpoint in the current test selector need not match a historic call.
  const localVoice=isCampaignVoice(call.profile)
  const voiceLabel=profile(call.profile)
  const speechkit=gigaSpeechkit||!giga&&(call.yandexOnly||localVoice&&(Array.isArray(metrics.speechkitFinalMs)||
    typeof metrics.speechkitReadyMs==='number'||String(metrics.inputTranscription).includes('SpeechKit')))
  const recognizer=gigaSpeechkit?'SpeechKit':giga?'GigaAM-v4':metrics.localSttFromStart?'Whisper на Mac':localRescue?'SpeechKit и локальный Whisper':'SpeechKit'
  const dialogue=giga?'GigaChat Pro':call.yandexOnly?'YandexGPT':'OpenAI Realtime'
  const route=(giga||speechkit?recognizer+' → ':'')+dialogue+' → '+voiceLabel
  const provider=call.yandexOnly?'Яндекс':'OpenAI'
  const analysisSummary=localAnalysis?(call.analysis?.status==='completed'?'Локальная сверка на Mac.':'Ошибка локальной сверки на Mac.'):giga?'Облачный разбор отключён.':call.analysis?.status==='completed'?provider+' завершил разбор текста.':
    call.analysis?.status==='failed'?'Ошибка разбора текста в '+(call.yandexOnly?'Яндексе':'OpenAI')+'.':
    call.ended&&call.status==='answered'?'Нет данных об облачном разборе.':''
  if(giga||speechkit||localVoice&&typeof metrics.dialogModel==='string')technical.push(['Диалог',route])
  if(typeof metrics.dialogModel==='string')technical.push(['Модель диалога',metrics.dialogModel])
  if(typeof metrics.localModelVersion==='number'&&typeof metrics.localModelMatches==='number'){
    technical.push(['Модель выбора следующего шага','Версия '+metrics.localModelVersion])
    technical.push(['Похожие ситуации из разметки',String(metrics.localModelMatches)])
  }
  const {contextTurns,styleMatches,subjectMatches,unclearLists}=metrics
  if(giga&&typeof metrics.styleDialogs==='number'&&typeof metrics.styleReplies==='number'){
    technical.push(['Профиль разговора',metrics.styleDialogs+' диалогов · '+metrics.styleReplies+' ответов'])
    if(typeof metrics.deadlineAnswers==='number')technical.push(['Вопросы при задержке GigaChat',String(metrics.deadlineAnswers)])
    if(typeof metrics.localClarifications==='number')technical.push(['Уточнения без ожидания модели',String(metrics.localClarifications)])
    if(typeof metrics.pauseCount==='number')technical.push(['Междометия',metrics.pauseCount+' · задержка считается до содержательного ответа'])
    if(typeof metrics.contextLibrary==='number'&&typeof metrics.contextExamples==='number')
      technical.push(['Примеры в запросах GigaChat',metrics.contextLibrary?
        metrics.contextExamples+' из '+metrics.contextEligible+' подходящих реплик · по исправлениям '+metrics.contextRevisions:
        'Нет проверенной библиотеки'])
    if(typeof metrics.similarSituations==='number'&&typeof metrics.situationsConsidered==='number')
      technical.push(['Подсказки по похожим ситуациям',metrics.indexedDialogs?
        metrics.similarSituations+' из '+metrics.situationsConsidered+' подходящих реплик':'Индекс не загружен'])
  }
  if((giga||speechkit)&&typeof contextTurns==='number'&&contextTurns>0&&typeof subjectMatches==='number'){
    const ofTurns=(n:number)=>n+' из '+count(contextTurns,'хода','ходов','ходов')
    if(typeof styleMatches==='number')technical.push(['Прогноз формы ответа',ofTurns(styleMatches)])
    technical.push(['Подсказка темы вопроса',ofTurns(subjectMatches)])
    if(!giga&&typeof metrics.styleHints==='number')technical.push(['Пример из базы диалогов',ofTurns(metrics.styleHints)])
    if(typeof metrics.guardedTurns==='number')technical.push(['Замена ответа до озвучки',ofTurns(metrics.guardedTurns)])
    if(typeof unclearLists==='number'&&unclearLists>0)technical.push(['План уточнить список культур',ofTurns(unclearLists)])
  }
  if(typeof metrics.introDuplicatesRemoved==='number'&&metrics.introDuplicatesRemoved>0)
    technical.push(['Пропущено повторов во вступлении',String(metrics.introDuplicatesRemoved)])
  if(typeof metrics.questionDuplicatesRemoved==='number'&&metrics.questionDuplicatesRemoved>0)
    technical.push(['Пропущено повторных вопросов',String(metrics.questionDuplicatesRemoved)])
  if(typeof metrics.introCutMs==='number')technical.push(['Перебили вступление',pretty(metrics.introCutMs/1000,2)+' с · '+(metrics.introHintError?'Ошибка подсказки':'Подсказка отправлена')])
  if(typeof metrics.inputTranscription==='string')technical.push(['Распознавание речи',metrics.inputTranscription])
  function delays(label:string,values:unknown){
    const stat=distribution(samples(values))
    if(stat)technical.push([label,count(stat.n,'замер','замера','замеров')+' · медиана '+pretty(stat.median)+' мс · P90 '+pretty(stat.p90)+' мс'])
  }
  if(giga&&!gigaSpeechkit){
    if(typeof metrics.gigaamReadyMs==='number')technical.push(['Подготовка GigaAM-v4 до набора',pretty(metrics.gigaamReadyMs)+' мс'])
    delays('Пауза для определения конца речи',metrics.gigaamEndpointMs)
    delays('От обнаружения паузы до результата GigaAM-v4',metrics.gigaamFinalMs)
    if(typeof metrics.gigaamEmpty==='number')technical.push(['GigaAM-v4 · без распознанных слов',String(metrics.gigaamEmpty)])
    if(typeof metrics.gigaamIssue==='string')technical.push(['Код ошибки распознавания',metrics.gigaamIssue])
  }
  if(speechkit){
    if(typeof metrics.speechkitReadyMs==='number')technical.push(['Подключение SpeechKit до набора',pretty(metrics.speechkitReadyMs)+' мс'])
    delays('Пауза для определения конца речи',metrics.speechkitEndpointMs)
    delays('От обнаружения паузы до результата SpeechKit',metrics.speechkitFinalMs)
    delays('Разница отметок конца фразы на Mac и в SpeechKit',metrics.speechkitCursorLagMs)
  }
  if(giga){
    const requests=Array.isArray(metrics.gigaTimings)?metrics.gigaTimings:[]
    if(requests.length){
      const done=requests.filter(t=>typeof t?.doneMs==='number').length
      const cancelled=requests.filter(t=>t?.issue==='cancelled').length
      const errors=requests.filter(t=>t?.issue&&t.issue!=='cancelled')
      const codes=new Set(errors.map(t=>t.http).filter(x=>Number.isInteger(x)&&x>=400))
      technical.push(['Запросы к GigaChat Pro',[
        'Завершено '+done+' из '+requests.length,cancelled?'прервано '+cancelled:'',
        errors.length?'ошибок '+errors.length:'',...Array.from(codes,code=>'HTTP '+code)
      ].filter(Boolean).join(' · ')])
      delays('От запроса до заголовков ответа GigaChat Pro',requests.map(t=>t?.headersMs))
    }
    const first=samples(requests.map(t=>t?.firstTextMs))
    delays('От запроса до первого текста GigaChat Pro',first.length?first:metrics.firstTextMs)
    delays('От запроса до конца ответа GigaChat Pro',requests.map(t=>t?.doneMs))
  }else{
    delays(call.yandexOnly?'От запроса до первого текста YandexGPT':'От запроса до первого текста OpenAI',metrics.firstTextMs)
  }
  if(call.yandexOnly&&Array.isArray(metrics.yandexTimings)){
    const waits=samples(metrics.yandexTimings.map(t=>t?.tlsReadyMs))
    if(waits.length)technical.push(['Ожидание нового соединения с YandexGPT','До '+pretty(Math.max(...waits))+' мс после запроса'])
  }
  for(const [field,label] of [
    ['speakerCheckMs','Сравнение голоса на Mac после накопления звука'],
    ['localSttMs','Ожидание распознавания на Mac'],
    ['localSttEndToFinalMs','От обнаружения паузы до результата '+backup],
    ['ordinaryPacketToAckMs','От получения последнего пакета речи до подтверждения первого звука АТС'],
    ['clarificationMs','Переспрос после нераспознанной реплики'],
    ['toolVoiceMs','Ответы с внешними запросами · от конца речи до звука на АТС'],
    ['bargeClearMs',metrics.bargeClock==='pbx_packet_received'?'От получения звука до подтверждения сброса на АТС':'От начала перебивания до подтверждения сброса на АТС']
  ] as const)delays(label,metrics[field])
  for(const [side,label] of [['handset','На телефоне'],['pbx','На АТС']]){
    const reports=metrics[side+'Reports'],jitter=metrics[side+'PeakJitterMs'],loss=metrics[side+'PeakLossPct']
    if(typeof reports!=='number')continue
    if(reports>0&&typeof jitter==='number'&&typeof loss==='number'){
      technical.push([label+' · пик джиттера',pretty(jitter,1)+' мс'])
      technical.push([label+' · пик потерь за интервал',pretty(loss,2)+' %'])
    }else technical.push([label+' · качество связи','Нет отчётов RTCP'])
  }
  if(typeof metrics.pbxAckGaps==='number'&&typeof metrics.pbxMaxAckMs==='number'){
    technical.push(['Подтверждения АТС дольше 60 мс',pretty(metrics.pbxAckGaps)+' · максимум '+pretty(metrics.pbxMaxAckMs)+' мс'])
  }
  if(Array.isArray(metrics.recordingInputHoles)){
    const holes=metrics.recordingInputHoles.flatMap(r=>Number.isFinite(r?.ms)&&Number.isFinite(r.endMs)&&r.endMs>r.ms?[r.endMs-r.ms]:[])
    technical.push(['Разрывы входящей дорожки дольше 40 мс',holes.length?
      count(holes.length,'разрыв','разрыва','разрывов')+' · максимум '+pretty(Math.max(...holes))+' мс · всего '+
        pretty(holes.reduce((sum,n)=>sum+n,0))+' мс. В записи на этих участках тишина. Потеря слов не установлена.':
      'Не обнаружены'])
  }
  if(typeof metrics.transcriptTailMs==='number')technical.push(['Возможен обрыв последней реплики','Начало · '+duration(metrics.transcriptTailMs)])
  if(Array.isArray(metrics.speechkitLateTurns)&&metrics.speechkitLateTurns.length){
    technical.push(['Медленные реплики SpeechKit, которые подхватил резерв',String(metrics.speechkitLateTurns.length)])
    if(typeof metrics.speechkitLateConflicts==='number')
      technical.push(['Расхождения в числах с поздним ответом SpeechKit',String(metrics.speechkitLateConflicts)])
    if(Array.isArray(metrics.speechkitLateAcks))technical.push(['Запоздалые ответы без повторной озвучки',String(metrics.speechkitLateAcks.length)])
  }
  if(Array.isArray(metrics.sttConflicts)&&metrics.sttConflicts.length)
    technical.push(['Расхождения в числах при распознавании',String(metrics.sttConflicts.length)+' · осталось сверить '+recognitionConflicts(call).length])
  if(localRescue&&Array.isArray(metrics.localSttTurns)){
    technical.push(['Фрагменты с распознаванием на Mac',String(metrics.localSttTurns.length)])
    technical.push([gigaSpeechkit?'Резерв GigaAM-v4':'Резерв на Mac',metrics.localSttTurns.length?'Номера реплик · '+metrics.localSttTurns.join(', '):'Активирован, без завершённых реплик'])
    if(Array.isArray(metrics.localSttRepairedTurns))technical.push(['Реплики, восстановленные после пропуска SpeechKit',metrics.localSttRepairedTurns.join(', ')])
    if(typeof metrics.localSttRepairTimeouts==='number')technical.push(['Реплики, которые Mac не успел распознать',String(metrics.localSttRepairTimeouts)])
    if(typeof metrics.localSttReused==='number')technical.push(['Реплик с ранним расчётом',String(metrics.localSttReused)])
    if(typeof metrics.localSttEmpty==='number')technical.push([backup+' · без распознанных слов',String(metrics.localSttEmpty)])
  }
  if(!metrics.localSttFromStart&&typeof metrics.speechkitEmpty==='number')technical.push(['SpeechKit · без распознанных слов',String(metrics.speechkitEmpty)])
  if(typeof metrics.weakEmpty==='number')technical.push(['Слабые звуки без слов, пропущенные без перебивания',String(metrics.weakEmpty)])
  if(typeof metrics.weakWords==='number'&&metrics.weakWords)technical.push(['Тихие реплики, принятые по расшифровке',String(metrics.weakWords)])
  if(typeof metrics.inputExpandedMs==='number')technical.push(['Ослабление тихого фона',pretty(metrics.inputExpandedMs/1000,1)+' с'])
  if(metrics.speakerMode==='local'){
    technical.push(['Голос собеседника',metrics.speakerRefs===2?'Закреплён по двум репликам':metrics.speakerRefs===1?'Предварительный, одна реплика':'Мало чистой речи'])
    technical.push(['Фрагменты с непохожим голосом',String(metrics.speakerRejected??0)])
    technical.push(['Сомнительные фрагменты без перебивания',String(metrics.speakerUncertain??0)])
  }else if(metrics.speakerMode==='level')technical.push(['Сравнение голоса','Недоступно. Работает фильтр звука.'])
  if(typeof metrics.speechkitUncertain==='number'&&metrics.speechkitUncertain)technical.push(['Реплики с неполным звуком',String(metrics.speechkitUncertain)])
  if(typeof metrics.speechkitIssue==='string')technical.push(['Код ошибки распознавания',metrics.speechkitIssue])
  if(typeof metrics.ttsModel==='string')technical.push(['Синтез речи',metrics.ttsModel])
  if(typeof metrics.ttsTempo==='number')technical.push(['Темп речи',pretty(metrics.ttsTempo,2)+'×'])
  if(typeof metrics.ttsWarmupMs==='number')technical.push(['Прогрев до набора',pretty(metrics.ttsWarmupMs/1000,2)+' с'])
  if(typeof metrics.ttsCacheHits==='number')technical.push(['Фраз из кэша',pretty(metrics.ttsCacheHits)])
  const synthesis=distribution(samples(metrics.ttsSynthesisMs))
  if(synthesis)technical.push(['Синтез без кэша',count(synthesis.n,'фраза','фразы','фраз')+' · медиана '+pretty(synthesis.median)+' мс · P90 '+pretty(synthesis.p90)+' мс'])
  if(typeof metrics.ttsCharacters==='number')technical.push(['Символов для синтеза',pretty(metrics.ttsCharacters)])
  if(typeof metrics.ttsStreams==='number')technical.push(['Потоков синтеза',pretty(metrics.ttsStreams)])
  if(typeof metrics.reasoningEffort==='string')technical.push(['Режим рассуждения',metrics.reasoningEffort])
  if(giga)technical.push(['Разбор текста',analysisSummary])
  else if(call.analysis){
    const {model,http,status,tokens}=call.analysis
    technical.push([call.yandexOnly?'Разбор текста в Яндексе':'Разбор текста в OpenAI',[status==='completed'?'Выполнен':'Ошибка',http?'HTTP '+http:'',model].filter(Boolean).join(' · ')])
    if(tokens!=null)technical.push(['Токенов на разбор',pretty(tokens)])
  }else if(speechkit&&analysisSummary)technical.push(['Разбор текста',analysisSummary])
  const second=call.transcriptState?.secondStatus
  const focused=call.transcriptState?.focusedPass
  if(call.transcriptState?.focusedStatus)technical.push(['Повтор по фрагментам',call.transcriptState.focusedStatus==='failed'?
    'Не завершён. Использован предыдущий разбор.':'Распознано '+(focused?.filter(l=>l.text).length??0)+' из '+(focused?.length??0)])
  if(second)technical.push(['Проверка на Mac',second==='processed'?count(call.transcriptState?.secondPass?.length??0,'фрагмент','фрагмента','фрагментов'):second==='failed'?'Ошибка':'Недоступна'])
  if(typeof metrics.inputFilter==='string')technical.push(['Фильтр микрофона',metrics.inputFilter==='webrtc'?'WebRTC и уровень речи':'По уровню сигнала'])
  if(metrics.noiseReduction==='local')technical.push(['Шумоподавление','На Mac перед распознаванием'])
  else if(typeof metrics.noiseReduction==='string')technical.push(['Шумоподавление Realtime',metrics.noiseReduction==='near_field'?'Для близкого микрофона':'Не подтверждено'])
  if(typeof metrics.inputSuppressedMs==='number')technical.push(['Приглушено вместе с паузами',(metrics.inputSuppressedMs/1000).toLocaleString('ru-RU',{maximumFractionDigits:1})+' с'])
  if(typeof metrics.turns==='number') technical.push(['Ходов диалога',String(metrics.turns)])
  if(typeof metrics.replies==='number') technical.push(['Ответов',String(metrics.replies)])
  if(typeof metrics.discarded==='number') technical.push(['Отброшено',String(metrics.discarded)])
  if(typeof metrics.reason==='string') technical.push(['Завершение',endReasons[metrics.reason] ?? metrics.reason])
  if(typeof metrics.source==='string') technical.push(['Источник',metrics.source])
  if(call.version>0) technical.push(['Версия кампании',String(call.version)])
  technical.push(['ID звонка',call.id])
  function jump(ms:number){
    setPosition(ms)
    const p=player.current
    if(p && p.readyState>0) p.currentTime=ms/1000
  }
  function seek(ms:number,target:TranscriptView='lines'){
    openTranscript(target)
    if(view!=='talk'){
      setView('talk')
      requestAnimationFrame(()=>player.current?.closest('.jr-session')?.querySelector('.jr-views')?.scrollIntoView({block:'nearest'}))
    }
    jump(ms)
    select(call.id,ms)
    // Only explicit clicks play private audio. Navigation and refresh just cue the player.
    const p=player.current
    if(p?.paused)void p.play().catch(()=>setPlaying(false))
  }
  useEffect(()=>{
    if(at!=null){setView('talk');jump(at)}
  },[at])
  return <article className="panel jr-session">
    <div className="jr-header">
      <div className="jr-line">
        <div className="jr-name"><h2>{heading(call)}</h2><span className={'jr-badge'+(call.status==='answered'?'':' jr-neutral')}>{statuses[call.status]}</span></div>
        <div className="jr-duration"><Clock3 size={15}/>{duration(call.durationMs)}</div>
      </div>
      <div className="jr-meta">
        {call.phone && call.phone!==heading(call) && <span>{call.phone}</span>}
        {call.company && <span>{voiceLabel}</span>}
        <span>{titleDate(call.started,zone)} · {time(call.started,zone,true)}</span>
      </div>
      {!call.recording && <div className="jr-archive"><Archive size={16}/>
        {archive && !call.transcript.length?'Со стенда SIP перенесены показатели без аудио и расшифровки.':
        call.ended?'Для этого звонка аудиозапись не сохранена.':localVoice&&call.status==='dialing'?'Готовим голос «'+voiceLabel+'» на Mac. Пока можно отменить вызов.':'Звонок ещё идёт.'}</div>}
      {call.error && <p className="jr-problem">{call.error}</p>}
      {giga&&<p className="jr-explain">{route}. {gigaSpeechkit&&localRescue&&'Резерв GigaAM-v4 на Mac. '}
        {analysisSummary}</p>}
      {speechkit&&!giga&&<p className="jr-explain">{route}. {metrics.localSttFromStart?'SpeechKit не подключился. Весь разговор распознавался на Mac. ':localRescue&&metrics.speechkitIssue?'После сбоя SpeechKit распознавание переключилось на Mac. ':localRescue?'Mac дополнительно проверил неразобранные реплики. ':''}
        {analysisSummary}{call.analysis?.status==='completed'&&call.result&&' В карточке '+count(call.result.items.length,'позиция','позиции','позиций')+'.'}
        {call.result?.action==='manager_review'&&call.recording&&' Сверьте условия по записи.'}{call.yandexOnly&&' OpenAI отключён.'}</p>}
    </div>
    {call.recording&&<Recording id={call.id} player={player} position={position} onTime={setPosition} onPlaying={setPlaying}/>}
    <div className="jr-views" role="group" aria-label="Данные звонка">
     {tabs.map(([key,title])=><button type="button" key={key} aria-pressed={key===view} onClick={()=>{setView(key);openTranscript('lines')}}>
      {title}{key==='tools'&&!!call.tools.length&&<small> {call.tools.length}</small>}
      {key==='talk'&&call.ended&&call.transcriptState?.complete===false&&<i aria-label="Есть пропуски"/>}
     </button>)}
    </div>
    {view==='talk'&&<Conversation call={call} position={position} at={at} playing={playing} pause={()=>player.current?.pause()}
      initialView={transcriptView} seek={seek} refresh={refresh} latest={latest} go={go} openTraining={openTraining}/>}
    {view==='summary'&&(call.result?<><ReplaySummary key={call.id+'-'+call.analysisAt} campaign={campaign} call={call} seek={seek} openTool={openTool}/>
      {giga&&<LocalReview call={call} refresh={refresh} latest={latest}/>}
      {latest&&!giga&&<Reanalyze key={call.id+'-'+call.analysisAt} call={call} refresh={refresh}/>}</>:<section className="jr-section jr-no-data">
        <h3>{!call.ended?'Разбор ещё не завершён':archive?'Техническая проверка':'Нет результата разговора'}</h3>
        <p>{!call.ended?'Данные обновятся после обработки звонка.':archive?'Этот сеанс проверял связь. Для извлечения условий нужна запись разговора или расшифровка.':'На этой попытке собеседник не ответил. Условия сделки не изменились.'}</p>
      </section>)}
    {view==='tools'&&(call.tools.length>0?<Tools logs={call.tools} zone={zone}/>:<section className="jr-section jr-no-data">
      <h3>Нет записей о вызовах инструментов</h3>
      <p>{giga?'В личном тесте GigaChat справочники и внешние действия отключены.':'Здесь появятся обращения к справочникам, ответы внешних сервисов и ID подтверждённых операций.'}</p></section>)}
    {view==='metrics'&&<><Metrics call={call}/>
    <section className="jr-section">
      <h3><AudioLines size={17}/>Данные сеанса</h3>
      <dl className="jr-dl">{technical.map(([label,value])=><div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>
    </section></>}
  </article>
}

export default function Journal(props:Props){
  return <CallBrowser key={props.campaign.id} {...props}/>
}

function CallBrowser({campaign,calls,selected,at,select,refresh,contacts,focusCall=false}:Props){
  const mobile=useSyncExternalStore(subscribeWidth,isMobile,()=>false)
  const [detail,setDetail]=useState(focusCall)
  const [training,setTraining]=useState('')
  function go(id:string,ms:number){
    setSearch('');setSearchOpen(false);setOnlyAudio(false);setDetail(true)
    setTraining(id);select(id,ms)
  }
  const [searchOpen,setSearchOpen]=useState(false)
  const [search,setSearch]=useState('')
  const [onlyAudio,setOnlyAudio]=useState(false)
  const input=useRef<HTMLInputElement>(null)
  const back=useRef<HTMLButtonElement>(null)
  const returnTo=useRef<number|null>(null)
  const filtersID=useId()
  useEffect(()=>{
    if(focusCall){
      setSearch('');setOnlyAudio(false);setSearchOpen(false);setDetail(true)
    }
  },[focusCall])
  const zone=campaign.config.phone.timezone
  const filtered=calls.filter(c=>(!onlyAudio || c.recording) &&
    (!search.trim()||[c.company,c.profile,profile(c.profile),c.gigaSpeechkit?'SpeechKit GigaChat Pro':c.giga?'GigaAM-v4 GigaChat Pro':'',c.phone,c.id,statuses[c.status],titleDate(c.started,zone),
      ...c.transcript.map(l=>l.text),...(c.transcriptState?.secondPass??[]).map(l=>l.text),...(c.transcriptState?.gaps??[]).filter(g=>!g.reviewed).map(g=>g.proposal),
      ...(c.transcriptState?.unplaced??[]),...c.tools.map(t=>t.name)].join(' ').toLowerCase().includes(search.toLowerCase().trim())))
  const index=Math.max(0,filtered.findIndex(c=>c.id===selected))
  const selectedCall=filtered[index]
  const scroller=useRef<HTMLDivElement>(null)
  const focused=useRef<HTMLButtonElement>(null)
  const focusOnMove=useRef(false)
  const showDetail=mobile && detail && !!selectedCall
  const showSearch=!mobile || searchOpen || !!search || onlyAudio
  function openCall(id:string){
    setTraining('')
    if(mobile) returnTo.current=window.scrollY
    select(id)
    setDetail(true)
  }
  function toggleSearch(){
    if(showSearch){
      setSearch('');setOnlyAudio(false);setSearchOpen(false)
    }else{
      setSearchOpen(true)
      requestAnimationFrame(()=>input.current?.focus())
    }
  }
  useEffect(()=>{
    if(!mobile)return
    if(showDetail){
      back.current?.focus({preventScroll:true})
      back.current?.scrollIntoView({block:'start'})
    }else if(returnTo.current!==null){
      focused.current?.focus({preventScroll:true})
      window.scrollTo(0,returnTo.current)
      returnTo.current=null
    }
  },[showDetail,mobile])
  function change(i:number,focus=false){
    if(!filtered[i]) return
    if(mobile){
      const row=scroller.current?.querySelectorAll<HTMLButtonElement>('.jr-call')[i]
      row?.focus()
      return
    }
    if(index===i){
      if(focus) focused.current?.focus()
      return
    }
    focusOnMove.current=focus
    select(filtered[i].id)
  }
  useEffect(()=>{
    const rail=scroller.current, choice=focused.current
    if(mobile || !rail || !choice) return
    if(focusOnMove.current){
      choice.focus({preventScroll:true})
      focusOnMove.current=false
    }
    const box=rail.getBoundingClientRect(), item=choice.getBoundingClientRect()
    const behavior=window.matchMedia('(prefers-reduced-motion: reduce)').matches?'instant':'smooth'
    if(rail.scrollWidth>rail.clientWidth)
      rail.scrollBy({left:item.left-box.left+(item.width-box.width)/2,behavior})
    else if(item.top<box.top || item.bottom>box.bottom)
      rail.scrollBy({top:item.top-box.top+(item.height-box.height)/2,behavior})
  },[selectedCall?.id,index,mobile])

  return <div className="jr-root">
    {!showDetail && <aside className="panel jr-index">
      {(!mobile || calls.length>0) && <div className="jr-index-head">
        <div className="jr-line jr-index-nav">
          {mobile?<button type="button" className="jr-find" aria-expanded={showSearch} aria-controls={filtersID}
            onClick={toggleSearch}>{showSearch?<><X size={16}/>Закрыть поиск</>:<><Search size={16}/>Поиск</>}</button>
            :<h3>Звонки <b className="jr-total">{filtered.length}</b></h3>}
          <Compare calls={filtered} zone={zone} current={mobile?'':selectedCall?.id} select={openCall}/>
        </div>
        <div className="jr-filters" id={filtersID} hidden={!showSearch}>
          <label className="jr-search"><Search size={16}/><input ref={input} aria-label="Поиск по номеру, компании, голосу или тексту разговора" placeholder="Номер или слова" value={search} onChange={e=>setSearch(e.target.value)}
            onKeyDown={e=>{if(mobile && e.key==='Escape')toggleSearch()}}/>
            {search && <button aria-label="Очистить поиск" onClick={()=>setSearch('')}><X size={15}/></button>}</label>
          <button className="jr-audio-filter" aria-pressed={onlyAudio} onClick={()=>setOnlyAudio(!onlyAudio)} title="Только с аудиозаписью" aria-label="Только с аудиозаписью"><Headphones size={17}/></button>
        </div>
      </div>}
      <div className="jr-scroll" ref={scroller}>
        {filtered.map((c,i)=>{
          const current=c.id===selectedCall?.id
          const date=titleDate(c.started,zone)
          const showDay=i===0 || date!==titleDate(filtered[i-1].started,zone)
          const Icon=c.status==='answered'?PhoneCall:PhoneMissed
          return <div className="jr-option" key={c.id}>
            {showDay && <div className="jr-day">{!mobile && <CalendarDays size={13}/>}{date}</div>}
            <button type="button" className="jr-call" ref={current?focused:null} aria-current={mobile?undefined:current} onClick={()=>openCall(c.id)}
              aria-label={heading(c)+(c.gigaSpeechkit?', SpeechKit и GigaChat Pro':c.giga?', GigaAM и GigaChat Pro':'')+', '+date+', '+time(c.started,zone)+', '+statuses[c.status]+', длительность '+duration(c.durationMs)}
              onKeyDown={e=>{
                const target=e.key==='Home'?0:e.key==='End'?filtered.length-1:
                  ['ArrowRight','ArrowDown'].includes(e.key)?i+1:['ArrowLeft','ArrowUp'].includes(e.key)?i-1:null
                if(target!=null){e.preventDefault();change(target,true)}
              }}>
              {!mobile && <span className="jr-icon"><Icon size={16}/></span>}
              <span className="jr-person"><b>{heading(c)}</b>
                {(c.gigaSpeechkit||c.giga)&&<span>{c.gigaSpeechkit?'SpeechKit':'GigaAM'} → GigaChat</span>}
                <span>{mobile?time(c.started,zone):
                c.company?(c.phone || statuses[c.status]):c.source==='sip-lab'?'SIP-стенд':statuses[c.status]}</span></span>
              <span className="jr-stamp">{!mobile && <b>{time(c.started,zone)}</b>}
                <span>{mobile && c.status!=='answered'?statuses[c.status]:duration(c.durationMs)}</span></span>
              {mobile && <ChevronRight className="jr-more" size={17}/>}
            </button>
          </div>
        })}
      </div>
    </aside>}
    {showDetail && <button className="jr-back" type="button" ref={back}
      onClick={()=>{returnTo.current??=0;setDetail(false)}}><ChevronLeft size={18}/>К списку</button>}
    {selectedCall ? (!mobile || showDetail) && <Session key={selectedCall.id} latest={contacts.some(c=>c.id===selectedCall.contactId&&c.lastCallId===selectedCall.id)} refresh={refresh} campaign={campaign} call={selectedCall} at={selectedCall.id===selected?at:undefined} select={select} go={go} openTraining={training===selectedCall.id}/>
      : <section className="panel jr-empty">{!mobile && <PhoneCall size={24}/>}<h3>{calls.length?'Нет подходящих звонков':'Звонков пока нет'}</h3>
        {calls.length>0 && <button className="btn small" onClick={()=>{setSearch('');setOnlyAudio(false)}}>Очистить фильтры</button>}</section>}
  </div>
}

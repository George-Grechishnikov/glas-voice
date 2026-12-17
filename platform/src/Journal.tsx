import { useEffect, useId, useRef, useState, useSyncExternalStore } from 'react'
import { Archive, ArrowUpRight, AudioLines, CalendarDays, ChartNoAxesColumn, Check, ChevronLeft, ChevronRight, CircleHelp, Clock3, FileText,
  Headphones, Link2, PhoneCall, PhoneMissed, Search, Timer, Wrench, X } from 'lucide-react'
import type { Call, Campaign, Fact, ToolLog, Contact } from '../shared.ts'
import {profileName as profile} from '../shared.ts'
import {Conversation,Reanalyze} from './Conversation.tsx'
import {compareReadings} from '../server/analysis-language.ts'
import {actionText} from './activity.ts'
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
const asText=(value:Fact['value'])=>typeof value==='boolean'?value?'Да':'Нет':String(value)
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

function Readings({call,seek,labels}:{call:Call,seek:(ms:number)=>void,labels:Map<string,string>}){
  const differences=compareReadings(call)
  const mentions=call.analysis?.mentions??[]
  const statuses={replaced:'Исправлено позже',stated:'Со слов собеседника',unclear:'Неясно'}
  return <>
    {!!differences.length&&<div className="jr-readings">
      <h4>Сверить по записи</h4>
      {differences.map(({label,live,local},i)=><div className="jr-audit-row" key={i}>
        <button type="button" className="jr-jump" onClick={()=>seek(local.ms)} aria-label={'К записи '+duration(local.ms)+' · '+label}>{duration(local.ms)}</button>
        <div><b>{label}</b><p><span>В звонке</span> «{live}»</p><p><span>На Mac</span> «{local.text}»</p></div>
      </div>)}
    </div>}
    {!!mentions.length&&<details className="jr-alternate">
      <summary>История упоминаний · {mentions.length}</summary>
      <p className="jr-explain">Здесь видно, как менялись условия. Цитата сама по себе не подтверждает договорённость.</p>
      {[...mentions].sort((a,b)=>a.ms-b.ms).map((m,i)=><div className="jr-audit-row" key={i}>
        <button type="button" className="jr-jump" onClick={()=>seek(m.ms)}>{duration(m.ms)}</button>
        <div><b>{labels.get(m.field)??m.field}</b><span> · {statuses[m.status]}</span><p>«{m.quote}»</p></div>
      </div>)}
    </details>}
  </>
}

function Evidence({campaign,call,seek,openTool}:{campaign:Campaign,call:Call,seek:(ms:number)=>void,openTool:(id:string)=>void}){
  const result=call.result
  if(!result) return null
  const schema=call.schema??campaign.config
  const labels=new Map(schema.fields.map(f=>[f.id,f.label]))
  const facts:{label:string,proof:Fact}[]=[]
  function add(label:string,proof?:Fact){
    if(proof?.quote || proof?.toolCallId) facts.push({label,proof})
  }
  for(const [id,f] of Object.entries(result.fields)) add(labels.get(id) ?? id,f)
  const prefix=(i:number)=>result.items.length>1?'№ '+(i+1)+' · ':''
  result.items.forEach((item,i)=>Object.entries(item.fields).forEach(([id,f])=>add(prefix(i)+(labels.get(id) ?? id),f)))
  const captured=facts.filter(({proof})=>proof.value!=null)
  add('Этап',result.evidence?.stage)
  add('Перезвон',result.evidence?.callback)
  add('Отказ',result.evidence?.refusal)
  add('Повторное уточнение',result.evidence?.clarification)
  const stage=schema.stages.find(s=>s.id===result.stageId)
  const missing=[
    ...schema.fields.filter(f=>f.scope==='contact'&&f.required&&result.fields[f.id]?.value==null).map(f=>f.label),
    ...result.items.flatMap((it,i)=>schema.fields.filter(f=>f.scope==='item'&&f.required&&it.fields[f.id]?.value==null).map(f=>prefix(i)+f.label))
  ]
  const next=actionText[result.action]
  const zone=call.schema?.timezone??campaign.config.phone.timezone
  return <section className="jr-section"><h3><Link2 size={17}/>Результат и источники</h3>
    <div className="jr-finding">
     <dl className="jr-dl">
      <div><dt>Этап</dt><dd>{stage?.label||'Не определён'}</dd></div>
      {captured.map(({label,proof},i)=><div key={i}><dt>{label}</dt><dd>{asText(proof.value)}</dd></div>)}
      <div><dt>Действие по итогам звонка</dt><dd>{next}</dd></div>
      {result.refusal!=='active'&&<div><dt>Причина отказа</dt><dd>{result.refusal==='refused_do_not_call'?'Не звонить':'Нецелевой'}</dd></div>}
      {result.callbackAt&&<div><dt>Договорились связаться</dt><dd>{new Date(result.callbackAt).toLocaleString('ru-RU',{timeZone:zone})} · {zone}</dd></div>}
     </dl>
     {missing.length>0&&<p>Без подтверждения — {missing.join(' · ')}</p>}
     {result.reason && result.reason!==stage?.label && (call.analysis?.status==='completed'?
       <details className="jr-why"><summary>{result.action==='manager_review'?'Почему нужна проверка':'Как принято решение'}</summary><p>{result.reason}</p></details>:<p>{result.reason}</p>)}
    </div>
    <Readings call={call} labels={labels} seek={seek}/>
    {!!facts.length&&<details className="jr-alternate"><summary>Цитаты к результату · {facts.length}</summary>
    {facts.map(({label,proof:f},i)=><div className="jr-proof" key={i}>
      <div><span>{label==='Этап'?'Основание этапа':label}</span>
        <b>{label==='Этап'?schema.stages.find(s=>s.id===f.value)?.label??asText(f.value):label==='Отказ'?(f.value==='refused_do_not_call'?'Не звонить':'Нецелевой'):label==='Перезвон'&&result.callbackAt?new Date(result.callbackAt).toLocaleString('ru-RU',{timeZone:zone}):asText(f.value)}</b></div>
      {f.quote && <div className="jr-cite">
        {f.ms!=null && <button className="jr-jump" onClick={()=>seek(f.ms!)}>{duration(f.ms)}</button>}
        <span>«{f.quote}»</span>
        {f.related?.map(q=><button key={q.ms} className="jr-jump" onClick={()=>seek(q.ms)} title={q.quote}>Основание · {duration(q.ms)}</button>)}
        {f.readbackMs!=null && <button className="jr-jump" onClick={()=>seek(f.readbackMs!)}>Вопрос · {duration(f.readbackMs)}</button>}
        {f.confirmedMs!=null && <button className="jr-jump" onClick={()=>seek(f.confirmedMs!)}>Ответ · {duration(f.confirmedMs)}</button>}
      </div>}
      {f.toolCallId && <button className="jr-jump" onClick={()=>openTool(f.toolCallId!)}>API · {f.toolCallId}<ArrowUpRight size={13}/></button>}
    </div>)}</details>}
  </section>
}

function Session({call,campaign,at,select,refresh,latest}:Pick<Props,'campaign'|'at'|'select'|'refresh'>&{call:Call,latest:boolean}){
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
  const [failed,setFailed]=useState(false)
  const archive=call.source==='sip-lab'
  const metrics=call.metrics
  const technical:[string,string][]=[]
  if(call.yandexOnly)technical.push(['Диалог','SpeechKit → YandexGPT → Глас'])
  if(typeof metrics.dialogModel==='string')technical.push(['Модель диалога',metrics.dialogModel])
  if(typeof metrics.introCutMs==='number')technical.push(['Перебили вступление',pretty(metrics.introCutMs/1000,2)+' с · '+(metrics.introHintError?'Ошибка подсказки':'Подсказка отправлена')])
  if(typeof metrics.inputTranscription==='string')technical.push(['Распознавание речи',metrics.inputTranscription])
  for(const [field,label] of [
    ['speechkitEndpointMs','Пауза для определения конца речи'],
    ['speechkitFinalMs','От обнаружения паузы до результата SpeechKit'],
    ['speechkitCursorLagMs','Разница отметок конца фразы на Mac и в SpeechKit'],
    ['clarificationMs','Переспрос после нераспознанной реплики'],
    ['firstTextMs',call.yandexOnly?'От запроса до первого текста YandexGPT':'От запроса до первого текста OpenAI'],
    ['toolVoiceMs','Ответы с внешними запросами · от конца речи до звука на АТС'],
    ['bargeClearMs','От начала перебивания до подтверждения сброса на АТС']
  ] as const){
    const stat=distribution(samples(metrics[field]))
    if(stat)technical.push([label,count(stat.n,'замер','замера','замеров')+' · медиана '+pretty(stat.median)+' мс · P90 '+pretty(stat.p90)+' мс'])
  }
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
  if(typeof metrics.speechkitEmpty==='number')technical.push(['Реплики без распознанных слов',String(metrics.speechkitEmpty)])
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
  if(call.analysis){
    const {model,http,status,tokens}=call.analysis
    technical.push(['Разбор текста',[status==='completed'?'Выполнен':'Ошибка',http?'HTTP '+http:'',model].filter(Boolean).join(' · ')])
    if(tokens!=null)technical.push(['Токенов на разбор',pretty(tokens)])
  }
  const second=call.transcriptState?.secondStatus
  if(second)technical.push(['Проверка на Mac',second==='processed'?count(call.transcriptState?.secondPass?.length??0,'фрагмент','фрагмента','фрагментов'):second==='failed'?'Ошибка':'Недоступна'])
  if(typeof metrics.inputFilter==='string')technical.push(['Фильтр микрофона',metrics.inputFilter==='webrtc'?'WebRTC и уровень речи':'По уровню сигнала'])
  if(metrics.noiseReduction==='local')technical.push(['Шумоподавление','На Mac до передачи в SpeechKit'])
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
  function seek(ms:number){setView('talk');jump(ms);select(call.id,ms)}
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
        {call.company && call.profile && <span>{profile(call.profile)}</span>}
        <span>{titleDate(call.started,zone)} · {time(call.started,zone,true)}</span>
      </div>
      {call.recording && !failed && <audio ref={player} key={call.id} controls preload="metadata"
        src={'/api/calls/'+encodeURIComponent(call.id)+'/recording'} aria-label="Запись разговора"
        onLoadedMetadata={()=>{if(position!=null)jump(position)}}
        onTimeUpdate={e=>setPosition(Math.round(e.currentTarget.currentTime*1000))} onError={()=>setFailed(true)}/>}
      {failed && <p className="jr-problem">Не удалось загрузить аудиозапись.</p>}
      {!call.recording && <div className="jr-archive"><Archive size={16}/>
        {archive && !call.transcript.length?'Со стенда SIP перенесены показатели без аудио и расшифровки.':
        call.ended?'Для этого звонка аудиозапись не сохранена.':call.profile==='omni'&&call.status==='dialing'?'Готовим голос «Локальный голос» на Mac. Пока можно отменить вызов.':'Звонок ещё идёт.'}</div>}
      {call.error && <p className="jr-problem">{call.error}</p>}
      {call.yandexOnly&&<p className="jr-explain">SpeechKit → YandexGPT → Глас. Проверка записи проходит на Mac. Позиции и условия сверяет менеджер. Повторный разбор через OpenAI отключён.</p>}
    </div>
    <div className="jr-views" role="group" aria-label="Данные звонка">
     {tabs.map(([key,title])=><button type="button" key={key} aria-pressed={key===view} onClick={()=>setView(key)}>
      {title}{key==='tools'&&!!call.tools.length&&<small> {call.tools.length}</small>}
      {key==='talk'&&call.ended&&call.transcriptState?.complete===false&&<i aria-label="Есть пропуски"/>}
     </button>)}
    </div>
    {view==='talk'&&<Conversation call={call} position={position} at={at} seek={seek} refresh={refresh} latest={latest}/>}
    {view==='summary'&&(call.result?<><Evidence campaign={campaign} call={call} seek={seek} openTool={openTool}/>
      {latest&&<Reanalyze call={call} refresh={refresh}/>}</>:<section className="jr-section jr-no-data">
        <h3>{!call.ended?'Разбор ещё не завершён':archive?'Техническая проверка':'Нет результата разговора'}</h3>
        <p>{!call.ended?'Данные обновятся после обработки звонка.':archive?'Этот сеанс проверял связь. Для извлечения условий нужна запись разговора или расшифровка.':'На этой попытке собеседник не ответил. Условия сделки не изменились.'}</p>
      </section>)}
    {view==='tools'&&(call.tools.length>0?<Tools logs={call.tools} zone={zone}/>:<section className="jr-section jr-no-data">
      <h3>Нет записей о вызовах инструментов</h3>
      <p>Здесь появятся обращения к справочникам, ответы внешних сервисов и ID подтверждённых операций.</p></section>)}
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
    (!search.trim()||[c.company,c.profile,profile(c.profile),c.phone,c.id,statuses[c.status],titleDate(c.started,zone),
      ...c.transcript.map(l=>l.text),...(c.transcriptState?.secondPass??[]).map(l=>l.text),...(c.transcriptState?.unplaced??[]),...c.tools.map(t=>t.name)].join(' ').toLowerCase().includes(search.toLowerCase().trim())))
  const index=Math.max(0,filtered.findIndex(c=>c.id===selected))
  const selectedCall=filtered[index]
  const scroller=useRef<HTMLDivElement>(null)
  const focused=useRef<HTMLButtonElement>(null)
  const focusOnMove=useRef(false)
  const showDetail=mobile && detail && !!selectedCall
  const showSearch=!mobile || searchOpen || !!search || onlyAudio
  function openCall(id:string){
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
      window.scrollTo(0,0)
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
              aria-label={heading(c)+', '+date+', '+time(c.started,zone)+', '+statuses[c.status]+', длительность '+duration(c.durationMs)}
              onKeyDown={e=>{
                const target=e.key==='Home'?0:e.key==='End'?filtered.length-1:
                  ['ArrowRight','ArrowDown'].includes(e.key)?i+1:['ArrowLeft','ArrowUp'].includes(e.key)?i-1:null
                if(target!=null){e.preventDefault();change(target,true)}
              }}>
              {!mobile && <span className="jr-icon"><Icon size={16}/></span>}
              <span className="jr-person"><b>{heading(c)}</b><span>{mobile?time(c.started,zone):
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
    {selectedCall ? (!mobile || showDetail) && <Session key={selectedCall.id} latest={contacts.some(c=>c.id===selectedCall.contactId&&c.lastCallId===selectedCall.id)} refresh={refresh} campaign={campaign} call={selectedCall} at={selectedCall.id===selected?at:undefined} select={select}/>
      : <section className="panel jr-empty">{!mobile && <PhoneCall size={24}/>}<h3>{calls.length?'Нет подходящих звонков':'Звонков пока нет'}</h3>
        {calls.length>0 && <button className="btn small" onClick={()=>{setSearch('');setOnlyAudio(false)}}>Очистить фильтры</button>}</section>}
  </div>
}

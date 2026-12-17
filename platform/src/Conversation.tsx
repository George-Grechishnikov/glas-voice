import {useEffect,useRef,useState} from 'react'
import {Check,Download,FileText,Headphones,Search,X} from 'lucide-react'
import type {Call,Gap,Line} from '../shared.ts'
import {Dialog,api,err,Spin} from './ui.tsx'

const who=(s:Line['speaker'])=>s==='assistant'?'ИИ-менеджер':'Собеседник'
const stamp=(ms:number)=>[Math.floor(ms/60000),Math.floor(ms/1000)%60].map(n=>String(n).padStart(2,'0')).join(':')
const reason:Record<string,string>={
 interrupted:'Ответ прервали',transcription_failed:'Ошибка распознавания',empty_transcript:'Речь не разобрана',
 transcription_timeout:'Распознавание не завершилось',audio_uncommitted:'Возможный пропуск речи',
 transport_error:'Связь прервалась',missing_timestamp:'Нет точной отметки времени'
}

type Entry=Line&{gap?:Gap,index?:number}
const noWords=(speaker:Line['speaker'])=>speaker==='assistant'?'Слов робота не прозвучало':'Фон без речи собеседника'
const draft=(gap:Gap)=>gap.proposalSource==='context'?'Черновик по всей дорожке':gap.proposalSource==='segment'?'Черновик по фрагменту':'Черновик'
function entries(c:Call):Entry[]{
 const pending=(c.transcriptState?.gaps??[]).flatMap((gap,index)=>gap.reviewed&&!gap.background?[]:[{
  speaker:gap.speaker,ms:gap.ms,text:gap.background?'':gap.proposal||'',gap,index
 }])
 return [...c.transcript,...pending].sort((a,b)=>a.ms-b.ms)
}

function save(c:Call,format:'txt'|'json'){
 const lines=entries(c)
 const content=format==='json'? JSON.stringify({
  id:c.id,campaignId:c.campaignId,version:c.version,started:c.started,ended:c.ended,
  status:c.status,durationMs:c.durationMs,schema:c.schema,transcript:c.transcript,
  transcriptState:c.transcriptState,result:c.result,analysis:c.analysis,analysisAt:c.analysisAt,toolCalls:c.tools.map(({id,name,status,confirmationId})=>({id,name,status,confirmationId}))
 },null,2):['Звонок '+c.id,c.started,
   !c.ended?'Разговор или обработка продолжается.':c.transcriptState?.complete?'':'Полнота текста не подтверждена.',
   ...(c.transcriptState?.unplaced??[]).map(t=>'[Без таймкода] Собеседник — '+t),
   ...lines.map(l=>l.gap?.background?'['+stamp(l.ms)+'] ['+noWords(l.speaker)+' · проверено]':'['+stamp(l.ms)+'] '+who(l.speaker)+' — '+
     (l.gap?'['+(reason[l.gap.reason]||'Пропуск')+(l.text?' · не проверено':'')+'] ':'')+l.text)
 ].join('\n')
 const link=document.createElement('a')
 link.href=URL.createObjectURL(new Blob([content],{type:format==='txt'?'text/plain;charset=utf-8':'application/json'}))
 link.download='glas-'+c.id+'.'+format
 link.click()
 setTimeout(()=>URL.revokeObjectURL(link.href),1000)
}

type Props={call:Call,position?:number,at?:number,seek:(ms:number)=>void,refresh:()=>Promise<void>,latest:boolean}
export function Conversation({call,position,at,seek,refresh,latest}:Props){
 const [query,filter]=useState('')
 const [edit,setEdit]=useState<Entry>()
 const [value,setValue]=useState('')
 const [checked,check]=useState(false)
 const [background,setBackground]=useState(false)
 const [error,warn]=useState('')
 const [busy,working]=useState(false)
 const focused=useRef<HTMLButtonElement>(null)
 const all=entries(call)
 const reviewable=!!call.ended&&call.recording&&!!call.result&&call.source==='platform'&&!!call.transcriptState
 const span=edit&&Array.isArray(call.metrics.transcriptSpans)?call.metrics.transcriptSpans.find(s=>s.speaker===edit.speaker&&s.ms===edit.ms):null
 const reviewEnd=edit?(edit.gap?.endMs??span?.endMs??call.transcript.find(l=>l.ms>edit.ms&&l.speaker===edit.speaker)?.ms??call.durationMs):0
 const rows=all.filter(l=>l.text.toLowerCase().includes(query.trim().toLowerCase()))
 const active=position==null?-1:rows.findLastIndex(l=>l.ms<=position)
 const state=call.transcriptState
 const alternate=(state?.secondPass??[]).filter(s=>s.text.toLowerCase().includes(query.trim().toLowerCase()))
 const missing=state?.gaps.filter(g=>!g.reviewed).length??0
 useEffect(()=>{
  if(at==null)return
  const node=focused.current
  if(node&&node.parentElement){
   const pane=node.parentElement
   const dy=node.getBoundingClientRect().top-pane.getBoundingClientRect().top
   if(dy<0||dy+node.offsetHeight>pane.clientHeight)pane.scrollTop+=dy-pane.clientHeight/3
  }
 },[at])
 async function verify(){
  if(!edit||!checked||(!background&&!value.trim())||busy)return
  working(true);warn('')
  try{
   await api('calls/'+call.id+'/gap',edit.gap?{index:edit.index,ms:edit.ms,text:background?'':value,background,listened:checked}:
    {speaker:edit.speaker,ms:edit.ms,before:edit.text,text:value,listened:checked})
   await refresh();setEdit(undefined)
  }catch(e){warn(err(e))}finally{working(false)}
 }
 return <section className="jr-section jr-text">
  <div className="jr-line"><h3><FileText size={17}/>Расшифровка</h3>
   {(all.length>0||!!state?.unplaced?.length)&&<div className="jr-exports">
    <button title="Скачать текст разговора" onClick={()=>save(call,'txt')}><Download size={15}/> TXT</button>
    <button title="Скачать текст и результат с источниками" onClick={()=>save(call,'json')}>JSON</button>
   </div>}
  </div>
  {call.source==='sip-lab'?<p className="jr-explain">Для этой проверки сохранились только технические показатели. Восстановить слова без исходного аудио нельзя.</p>:
   !call.ended?<p className="jr-explain">{call.recording?'Запись сохранена. Идёт обработка.':'Реплики появятся по мере распознавания.'}</p>:
   !all.length?<p className="jr-explain">{call.status==='answered'?'Распознанных реплик нет. Проверьте аудио.':'Разговор не состоялся.'}</p>:
   !state?.complete?<p className="jr-incomplete">{missing?'Фрагментов для сверки — '+missing+'. Текст с пометкой «Черновик» исключён из источников.':'Есть риск пропуска речи. Проверьте запись вручную.'}</p>:null}
  {state?.unplaced?.map((t,i)=><p key={i} className="jr-incomplete">Собеседник · без отметки времени — {t}</p>)}
  {all.length>3&&<label className="jr-text-find"><Search size={16}/><input type="search" value={query} onChange={e=>filter(e.target.value)}
    aria-label="Поиск по тексту разговора" placeholder="Найти слова в разговоре"/>{query&&<button aria-label="Сбросить поиск" onClick={()=>filter('')}><X size={15}/></button>}</label>}
  {query&&!rows.length&&!alternate.length&&<p className="jr-explain">Таких слов в тексте нет.</p>}
  {alternate.length>0&&<details className="jr-alternate" open={query.trim()&&!rows.length?true:undefined}>
    <summary>Вторая расшифровка · {alternate.length}</summary>
    <p className="jr-explain">Модель на Mac проверила всю входящую дорожку. Это черновик. Сравните с записью перед правкой.</p>
    <div className="jr-transcript">{alternate.map(l=><button type="button" key={l.ms} className="jr-utterance"
     onClick={()=>seek(l.ms)} aria-current={position!=null&&position>=l.ms&&position<l.endMs}>
     <span className="jr-offset">{stamp(l.ms)}</span><span>{l.text}</span></button>)}</div>
  </details>}
  {rows.length>0&&<div className="jr-transcript">{rows.map((line,i)=><button type="button" ref={i===active?focused:null}
    className={'jr-utterance'+(line.speaker==='assistant'?' jr-robot':'')+(line.gap&&!line.gap.reviewed?' jr-gap':'')} aria-current={i===active}
    key={line.speaker+'-'+line.ms+'-'+i} onClick={()=>seek(line.ms)}>
    <span className="jr-offset">{stamp(line.ms)}</span><span>
     {line.gap?.background?<b>{noWords(line.speaker)} · проверено</b>:<>
      <b>{who(line.speaker)}{line.source==='reviewed'?' · сверено':line.gap?' · '+(reason[line.gap.reason]||'Пропуск'):''}</b>
      {line.gap?(line.text?draft(line.gap)+' · '+line.text:'Нет надёжного текста'):line.text}
     </>}
    </span>
  </button>)}</div>}
  {reviewable&&!!call.transcript.length&&<details className="jr-alternate">
    <summary>Сверить слова с записью</summary>
    <p className="jr-explain">{latest?'После правки карточка останется на проверке, дозвон — на паузе.':'Сверка архивного разговора сохранит текущую карточку. Запрет на звонки действует для всего номера.'}</p>
    <div className="jr-transcript">{rows.filter(l=>!l.gap).map((l,i)=><button type="button" className="jr-utterance"
      key={i} onClick={()=>{seek(l.ms);setEdit(l);setValue(l.text);setBackground(false);check(false);warn('')}}>
      <span className="jr-offset">{stamp(l.ms)}</span><span><b>{who(l.speaker)}</b>{l.text}</span>
    </button>)}</div>
  </details>}
  {!!missing&&reviewable&&<div className="jr-verify">
   {all.filter(l=>l.gap&&!l.gap.reviewed).map(l=><button key={l.index} className="btn small" onClick={()=>{
    seek(l.ms);setEdit(l);setValue(l.text);setBackground(false);check(false);warn('')
   }}><Headphones size={14}/>Сверить {stamp(l.ms)} · {who(l.speaker)}</button>)}
  </div>}
  {edit&&<Dialog title="Сверка с записью" onClose={()=>setEdit(undefined)} locked={busy}>
    <p>{who(edit.speaker)} · {stamp(edit.ms)} — {stamp(reviewEnd)}</p>
    <audio controls preload="metadata" src={'/api/calls/'+call.id+'/recording#t='+Math.max(0,edit.ms-220)/1000+','+(reviewEnd+300)/1000} aria-label="Фрагмент записи"/>
    {edit.gap&&<label className="check"><input type="checkbox" checked={background} onChange={e=>{setBackground(e.target.checked);check(false)}}/>{noWords(edit.speaker)}</label>}
    {!background&&<label className="field"><span>Дословная реплика</span><textarea rows={4} maxLength={4000} value={value} onChange={e=>{check(false);setValue(e.target.value)}}/></label>}
    <p className="muted">Если слова не разобрать, оставьте фрагмент на проверке. Исходное аудио и предыдущая версия сохранятся. Неподтверждённые после правки условия вернутся на проверку.</p>
    <label className="check"><input type="checkbox" checked={checked} onChange={e=>check(e.target.checked)}/>{background?'Я прослушал фрагмент. Слов этого участника здесь нет.':'Я прослушал фрагмент и сверил слова.'}</label>
    {error&&<p className="jr-problem" role="alert">{error}</p>}
    <button className="btn primary" disabled={busy||!checked||(!background&&!value.trim())} onClick={verify}>{busy?<Spin/>:<Check size={16}/>}{background?'Подтвердить отсутствие слов':'Подтвердить текст'}</button>
  </Dialog>}
 </section>
}

export function Reanalyze({call,refresh}:{call:Call,refresh:()=>Promise<void>}){
 const [open,show]=useState(false)
 const [busy,working]=useState(false)
 const [error,warn]=useState('')
 if(call.yandexOnly||!call.ended||call.edited||!call.recording||!call.transcriptState||call.result?.action!=='manager_review'||
    call.result.refusal!=='active'||!call.transcript.some(l=>l.speaker==='user'))return null
 const partial=!call.transcriptState.complete
 if(partial&&(call.analysis?.status==='completed'||call.result.items.length||call.result.stageId||call.result.callbackAt||
    Object.values(call.result.fields).some(f=>f.value!=null)))return null
 async function run(){
  working(true);warn('')
  try{
   await api('calls/'+call.id+'/analyze',{consent:true,analysisAt:call.analysisAt??null,partial})
   await refresh();show(false)
  }catch(e){warn(err(e))}finally{working(false)}
 }
 return <div className="jr-verify"><button className="btn small" onClick={()=>{warn('');show(true)}}>Повторить разбор</button>
  {open&&<Dialog title="Повторный разбор" locked={busy} onClose={()=>show(false)}>
   <p>Текст разговора, схема и доступные данные инструментов будут переданы в OpenAI. Запрос оплачивается по тарифу API.</p>
   <p>{partial?'В тексте есть пропуски. Результат останется на проверке, дозвон на паузе. ':'Карточка обновится. '}Предыдущая версия сохранится. Звонки и внешние действия не запустятся.</p>
   {error&&<p className="jr-problem" role="alert">{error}</p>}
   <div className="end"><button className="btn" disabled={busy} onClick={()=>show(false)}>Отмена</button>
    <button className="btn primary" disabled={busy} onClick={run}>{busy?<Spin/>:null}Подтверждаю расходы</button></div>
  </Dialog>}
 </div>
}

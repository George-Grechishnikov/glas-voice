import {useEffect,useRef,useState,type RefObject} from 'react'
import {Check,Download,FileText,Headphones,Pause,PencilLine,Play,RotateCcw,Search,X} from 'lucide-react'
import {isCampaignVoice,type Call,type Gap,type Line} from '../shared.ts'
import {Dialog,api,err,Spin} from './ui.tsx'
import {reconciliation} from '../language/evidence.ts'
import {Training} from './Training.tsx'

const who=(s:Line['speaker'])=>s==='assistant'?'ИИ-менеджер':'Собеседник'
const stamp=(ms:number)=>[Math.floor(ms/60000),Math.floor(ms/1000)%60].map(n=>String(n).padStart(2,'0')).join(':')
const precise=(ms:number)=>stamp(ms)+','+String(Math.floor(ms%1000/10)).padStart(2,'0')
const reason:Record<string,string>={
 interrupted:'Ответ прервали',transcription_failed:'Ошибка распознавания',empty_transcript:'Речь не разобрана',
 transcription_timeout:'Распознавание не завершилось',audio_uncommitted:'Возможный пропуск речи',
 transport_error:'Связь прервалась',missing_timestamp:'Нет точной отметки времени',
 speaker_uncertain:'Неясно, чей голос',speaker_background:'Возможен фоновый голос'
}

type Entry=Line&{gap?:Gap,index?:number,endMs?:number,focused?:boolean,giga?:boolean}
const noWords=(speaker:Line['speaker'])=>speaker==='assistant'?'Слов робота не прозвучало':'Фон без речи собеседника'
const draft=(gap:Gap)=>gap.proposalSource==='context'?'Черновик по всей дорожке':gap.proposalSource==='segment'?'Черновик по фрагменту':'Черновик'
function entries(c:Call):Entry[]{
 const pending=(c.transcriptState?.gaps??[]).flatMap((gap,index)=>gap.reviewed&&!gap.background?[]:[{
  speaker:gap.speaker,ms:gap.ms,endMs:gap.endMs,text:gap.background?'':gap.proposal||'',gap,index
 }])
 const spans=Array.isArray(c.metrics.transcriptSpans)?c.metrics.transcriptSpans:[]
 const lines=c.transcript.map(l=>{
  const span=spans.find(s=>s?.speaker===l.speaker&&s.ms===l.ms&&Number.isFinite(s.endMs)&&s.endMs>l.ms)
   ??c.transcriptState?.gaps.find(g=>g.reviewed&&!g.background&&g.ms===l.ms&&g.speaker===l.speaker)
  return {...l,endMs:span?.endMs}
 })
 return [...lines,...pending].sort((a,b)=>a.ms-b.ms)
}
function origin(l:Entry){
 if(l.giga)return 'GigaAM · повторное распознавание'
 if(l.focused)return 'Повтор по фрагменту · черновик'
 if(l.gap?.background)return noWords(l.speaker)+' · проверено'
 if(l.gap?.acoustic&&!l.text)return l.gap.acoustic==='possible_echo'?'Возможное эхо':'Тихий звук'
 if(l.gap)return (reason[l.gap.reason]||'Пропуск')+(l.text?' · '+draft(l.gap):'')
 return l.source==='reviewed'?'Сверено вручную':l.source==='local'?'По записи · черновик':'Во время звонка'
}
function save(c:Call,format:'txt'|'json'){
 const lines=entries(c)
 const content=format==='json'? JSON.stringify({
  id:c.id,campaignId:c.campaignId,version:c.version,started:c.started,ended:c.ended,
  status:c.status,durationMs:c.durationMs,schema:c.schema,transcript:c.transcript,
  sttConflicts:c.metrics.sttConflicts,transcriptSpans:c.metrics.transcriptSpans,transcriptTailMs:c.metrics.transcriptTailMs,recordingInputHoles:c.metrics.recordingInputHoles,
  transcriptState:c.transcriptState,result:c.result,analysis:c.analysis,analysisAt:c.analysisAt,toolCalls:c.tools.map(({id,name,status,confirmationId})=>({id,name,status,confirmationId}))
 },null,2):['Звонок '+c.id,c.started,
   !c.ended?'Разговор или обработка продолжается.':c.transcriptState?.complete?'':'Полнота текста не подтверждена.',
   ...(c.transcriptState?.unplaced??[]).map(t=>'[Без таймкода] Собеседник — '+t),
   ...lines.map(l=>'['+precise(l.ms)+(l.endMs!=null?'–'+precise(l.endMs):'')+'] '+who(l.speaker)+' · '+origin(l)+
     (c.metrics.transcriptTailMs===l.ms?' · возможен обрыв реплики':'')+(l.text?' — '+l.text:'')),
   ...(Array.isArray(c.metrics.sttConflicts)&&c.metrics.sttConflicts.length?['','Исходные варианты распознавания чисел',
    ...c.metrics.sttConflicts.map(l=>'['+precise(l.ms)+'] '+(l.source==='speechkit_late'?'SpeechKit (позже) / запись в диалоге · ':'Словами / цифрами · ')+l.raw+' / '+l.normalized)]:[]),
   ...(c.transcriptState?.secondPass?.length?['','Локальная перепроверка дорожки собеседника · черновик, не источник фактов',
    ...c.transcriptState.secondPass.map(l=>'['+precise(l.ms)+'–'+precise(l.endMs)+'] '+l.text)]:[]),
   ...(c.transcriptState?.gigaPass?.length?['','GigaAM · повтор по записи, черновик',
    ...c.transcriptState.gigaPass.map(l=>'['+precise(l.ms)+'–'+precise(l.endMs)+'] '+l.text)]:[]),
   ...(c.transcriptState?.focusedPass?.length?['','Повторное распознавание отдельных реплик · черновик',
    ...c.transcriptState.focusedPass.map(l=>'['+precise(l.ms)+'–'+precise(l.endMs)+'] '+(l.text||'Нет надёжного текста'))]:[])
 ].join('\n')
 const link=document.createElement('a')
 link.href=URL.createObjectURL(new Blob([content],{type:format==='txt'?'text/plain;charset=utf-8':'application/json'}))
 link.download='glas-'+c.id+'.'+format
 link.click()
 setTimeout(()=>URL.revokeObjectURL(link.href),1000)
}

type Channel='both'|Line['speaker']
type AudioProps={id:string,player:RefObject<HTMLAudioElement|null>,position?:number,
 onTime?:(ms:number)=>void,onPlaying?:(value:boolean)=>void,clip?:{speaker:Line['speaker'],ms:number,endMs:number}}
export function Recording({id,player,position,onTime,onPlaying,clip}:AudioProps){
 const [track,setTrack]=useState<Channel>(clip?.speaker??'both')
 const [failed,setFailed]=useState(false)
 const resume=useRef(false)
 const speed=useRef(1)
 const start=clip?Math.max(0,clip.ms-220)/1000:0
 const end=clip?(clip.endMs+300)/1000:Infinity
 const url='/api/calls/'+encodeURIComponent(id)+'/recording'+(track==='both'?'':'?channel='+track)
 function switchTrack(next:Channel){
  if(next===track)return
  const p=player.current
  if(p){
   resume.current=!p.paused
   speed.current=p.playbackRate
   if(p.readyState)onTime?.(Math.round(p.currentTime*1000))
   p.pause()
  }
  setFailed(false)
  setTrack(next)
 }
 return <div className="jr-listener">
  <audio ref={player} key={track} controls preload="metadata" src={url} aria-label={clip?'Фрагмент записи':'Запись разговора'}
   onLoadedMetadata={e=>{
    const p=e.currentTarget
    p.currentTime=clip?start:(position??0)/1000
    p.playbackRate=speed.current
    if(resume.current){resume.current=false;void p.play().catch(()=>onPlaying?.(false))}
   }}
   onPlay={e=>{
    const p=e.currentTarget
    if(clip&&(p.currentTime<start||p.currentTime>=end))p.currentTime=start
    onPlaying?.(true)
   }}
   onPause={e=>{if(player.current===e.currentTarget)onPlaying?.(false)}}
   onTimeUpdate={e=>{
    const p=e.currentTarget
    if(!p.readyState||player.current!==p)return
    if(clip&&p.currentTime>=end)p.pause()
    onTime?.(Math.round(p.currentTime*1000))
   }}
   onError={e=>{if(player.current===e.currentTarget){setFailed(true);onPlaying?.(false);resume.current=false}}}/>
  <div className="jr-track" role="group" aria-label="Дорожка записи">
   {(['both','user','assistant'] as const).map(key=><button type="button" key={key} aria-pressed={track===key}
    onClick={()=>switchTrack(key)}>{key==='both'?'Оба':who(key)}</button>)}
   {clip&&!failed&&<button type="button" title="Повторить фрагмент" aria-label="Повторить фрагмент"
    onClick={()=>{const p=player.current;if(p){p.currentTime=start;void p.play().catch(()=>setFailed(true))}}}><RotateCcw size={15}/></button>}
  </div>
  {failed&&<p className="jr-problem" role="alert">Дорожка недоступна. Выберите другую или <button type="button"
    onClick={()=>{setFailed(false);player.current?.load()}}>загрузите заново</button>.</p>}
 </div>
}

export type TranscriptView='lines'|'gaps'|'local'|'noise'
type Props={call:Call,position?:number,at?:number,playing:boolean,pause:()=>void,initialView:TranscriptView,
 seek:(ms:number)=>void,refresh:()=>Promise<void>,latest:boolean,go:(id:string,ms:number)=>void,openTraining:boolean}
export function Conversation({call,position,at,playing,pause,initialView,seek,refresh,latest,go,openTraining}:Props){
 const [query,filter]=useState('')
 const [view,changeView]=useState(initialView)
 const [edit,setEdit]=useState<Entry>()
 const [value,setValue]=useState('')
 const [checked,check]=useState(false)
 const [background,setBackground]=useState(false)
 const [error,warn]=useState('')
 const [busy,working]=useState(false)
 const focused=useRef<HTMLButtonElement>(null)
 const clip=useRef<HTMLAudioElement>(null)
 const state=call.transcriptState
 const all=entries(call)
 const reviewable=!!call.ended&&!call.analysisProgress&&call.recording&&!!call.result&&call.source==='platform'&&!!state&&!!call.contactId
 const reviewEnd=edit?(edit.endMs??call.transcript.find(l=>l.ms>edit.ms&&l.speaker===edit.speaker)?.ms??call.durationMs):0
 const local:Entry[]=[...state?.secondPass??[],...(state?.focusedPass??[]).map(l=>({...l,focused:true})),
   ...(state?.gigaPass??[]).map(l=>({...l,giga:true}))]
   .sort((a,b)=>a.ms-b.ms).map(l=>({...l,speaker:'user',source:'local'}))
 // Only overlap actual intervals. A neighbouring phrase is never a substitute for missing audio.
 const variants=edit&&edit.speaker==='user'&&edit.endMs!=null?local.filter(l=>l.ms<edit.endMs!&&l.endMs!>edit.ms):[]
 const term=query.trim().toLowerCase()
 const matches=(l:Entry)=>!term||l.text.toLowerCase().includes(term)
 const lines=all.filter(l=>!l.gap&&l.source!=='local')
 const gaps=all.filter(l=>l.gap&&!l.gap.reviewed)
 const noise=gaps.filter(l=>l.gap?.acoustic&&!l.text)
 const candidates=gaps.filter(l=>!l.gap?.acoustic||l.text)
 const audit=reconciliation(call,call.result)
 const backgroundOnly=all.filter(l=>l.gap?.reviewed&&l.gap.background)
 const choices=[
  {id:'lines',title:'Реплики',rows:lines},{id:'gaps',title:'Пропуски',rows:candidates},
  {id:'noise',title:'Тихие и эхо',rows:noise},
  {id:'local',title:'По записи',rows:[...local,...all.filter(l=>l.source==='local')]}
 ] as const
 const available=choices.filter(t=>t.rows.length).map(t=>({...t,rows:t.rows.filter(matches)}))
 const chosen=available.find(t=>t.id===view&&t.rows.length)??available.find(t=>t.rows.length)??available[0]
 const rows=chosen?.rows??[]
 const active=position==null?-1:rows.findLastIndex(l=>l.ms<=position&&
   (l.endMs!=null?position<l.endMs:!all.some(s=>!s.gap&&s.ms>l.ms&&s.ms<=position)))
 useEffect(()=>{
  if(at==null&&!playing&&position==null)return
  const node=focused.current
  const pane=node?.closest('.jr-transcript')
  if(!node||!pane)return
  const dy=node.getBoundingClientRect().top-pane.getBoundingClientRect().top
  if(dy<0||dy+node.offsetHeight>pane.clientHeight)pane.scrollTop+=dy-pane.clientHeight/3
 },[at,active,chosen?.id,playing])
 function review(l:Entry){
  pause()
  setEdit(l);setValue(l.text);setBackground(false);check(false);warn('')
 }
 async function verify(){
  if(!reviewable||!edit||!checked||(!background&&!value.trim())||busy)return
  working(true);warn('')
  try{
   await api('calls/'+call.id+'/gap',edit.gap?{index:edit.index,ms:edit.ms,text:background?'':value,background,listened:checked}:
    {speaker:edit.speaker,ms:edit.ms,before:edit.text,text:value,listened:checked})
   await refresh();setEdit(undefined)
  }catch(e){warn(err(e))}finally{working(false)}
 }
 return <section className="jr-section jr-text">
  <div className="jr-line"><h3><FileText size={17}/>Расшифровка</h3>
   {(all.length>0||!!local.length||!!state?.unplaced?.length)&&<div className="jr-exports">
    <button title="Скачать текст разговора" onClick={()=>save(call,'txt')}><Download size={15}/> TXT</button>
    <button title="Скачать текст и результат с источниками" onClick={()=>save(call,'json')}>JSON</button>
   </div>}
  </div>
  {call.source==='sip-lab'?<p className="jr-explain">Для этой проверки сохранились только технические показатели. Восстановить слова без исходного аудио нельзя.</p>:
   call.analysisProgress?null:
   !call.ended?<p className="jr-explain">Реплики появятся по мере распознавания.</p>:
   !all.length?<p className="jr-explain">{call.status==='answered'?'Распознанных реплик нет. Проверьте аудио.':'Разговор не состоялся.'}</p>:
   !state?.complete&&!gaps.length?<p className="jr-incomplete">Есть риск пропуска речи. Проверьте запись вручную.</p>:null}
  {state?.unplaced?.map((t,i)=><p key={i} className="jr-incomplete">Собеседник · без отметки времени — {t}</p>)}
  {available.length>1&&<div className="jr-sources" role="group" aria-label="Текст разговора">
   {available.map(t=><button type="button" key={t.id} aria-pressed={chosen?.id===t.id} disabled={!!term&&!t.rows.length}
    title={t.id==='local'?'Перепроверка по записи':undefined}
    onClick={()=>changeView(t.id)}>{t.title} <span>{t.rows.length}</span></button>)}
  </div>}
  {chosen?.id==='local'?<>
   <p className="jr-explain">Черновики распознавания дорожки собеседника. Исходные реплики сохранены.</p>
   {state?.gigaStatus==='failed'&&<p className="jr-incomplete">Не удалось перепроверить фрагменты в GigaAM.</p>}
   {audit.resolved.map((d,i)=><p key={'done-'+i} className="jr-explain">{d.label} · уточнено продавцом в <button type="button" onClick={()=>seek(d.replacement.ms!)}>{precise(d.replacement.ms!)}</button></p>)}
   {audit.pending.map((d,i)=><p key={'pending-'+i} className="jr-incomplete">{d.label} · <button type="button" onClick={()=>seek(d.ms)}>Сверить в {precise(d.ms)}</button></p>)}
  </>:
   chosen?.id==='noise'?<p className="jr-explain">Здесь возможны эхо или тихая речь. Фрагменты сохранены для проверки.</p>:
   chosen?.id==='gaps'?<p className="jr-incomplete">Проверьте, есть ли речь. Черновики не входят в источники фактов.</p>:
   !call.analysisProgress&&!!gaps.length&&<p className="jr-incomplete">Текст неполный. <button type="button" onClick={()=>{filter('');changeView(candidates.length?'gaps':'noise')}}>Проверить пропуски</button></p>}
  {all.length+local.length>3&&<label className="jr-text-find"><Search size={16}/><input type="search" value={query} onChange={e=>filter(e.target.value)}
    aria-label="Поиск по тексту разговора" placeholder="Найти слова в разговоре"/>{query&&<button aria-label="Сбросить поиск" onClick={()=>filter('')}><X size={15}/></button>}</label>}
  {term&&!rows.length&&<p className="jr-explain">Таких слов в тексте нет.</p>}
  {rows.length>0&&<div className="jr-transcript" key={chosen.id}>{rows.map((l,i)=>{
   const current=active===i
   const canReview=reviewable&&l.source!=='local'
   const title=who(l.speaker)+' · '+precise(l.ms)+(l.endMs!=null?' — '+precise(l.endMs):'')
   return <div className={'jr-turn'+(l.speaker==='assistant'?' jr-robot':'')+(l.gap?' jr-gap':'')} key={l.speaker+'-'+l.ms+'-'+i}>
    <button type="button" ref={current?focused:null} className="jr-utterance" aria-current={current}
     title={(call.recording?current&&playing?'Пауза · ':'Слушать · ':'')+title}
     onClick={()=>current&&playing?pause():seek(l.ms)}>
     <span className="jr-offset">{stamp(l.ms)}{call.recording&&(current&&playing?<Pause size={13}/>:<Play size={13}/>)}</span>
     <span><b>{who(l.speaker)}{(l.source||l.gap)&&' · '+origin(l)}{call.metrics.transcriptTailMs===l.ms&&' · возможен обрыв фразы'}</b>
      {l.text||'Нет надёжного текста'}</span>
    </button>
    {canReview&&<button className="jr-edit" title="Сверить слова с записью" aria-label={'Сверить '+title} onClick={()=>review(l)}>
      {l.gap?<Headphones size={16}/>:<PencilLine size={15}/>}</button>}
   </div>
  })}</div>}
  {!!backgroundOnly.length&&<details className="jr-alternate">
    <summary>Проверено без речи · {backgroundOnly.length}</summary>
    {backgroundOnly.map(l=><div key={l.index} className="jr-audit-row">
     <button type="button" className="jr-jump" onClick={()=>seek(l.ms)}>{stamp(l.ms)}</button>
     <span>{noWords(l.speaker)}</span></div>)}
  </details>}
  {call.source==='platform'&&call.status==='answered'&&call.ended&&call.recording&&isCampaignVoice(call.profile)&&
   String(call.metrics.inputTranscription).includes(call.giga&&!call.gigaSpeechkit?'GigaAM':'SpeechKit')&&
   <Training key={call.id} callId={call.id} voice={call.profile} seek={seek} stamp={stamp} go={go} openTraining={openTraining}/>}
  {edit&&<Dialog title="Сверка с записью" onClose={()=>setEdit(undefined)} locked={busy}>
    <p>{who(edit.speaker)} · {precise(edit.ms)} — {precise(reviewEnd)}<br/><span className="muted">{origin(edit)}</span></p>
    <Recording id={call.id} player={clip} clip={{speaker:edit.speaker,ms:edit.ms,endMs:reviewEnd}}/>
    {!!variants.length&&<div className="jr-variants"><b>Повторное распознавание · тот же участок</b>
     {variants.map((l,i)=><p key={l.ms+"-"+i}>{precise(l.ms)} — {precise(l.endMs!)} · {l.text}</p>)}</div>}
    {edit.gap&&<label className="check"><input type="checkbox" checked={background} onChange={e=>{setBackground(e.target.checked);check(false)}}/>{noWords(edit.speaker)}</label>}
    {!background&&<label className="field"><span>Дословная реплика</span><textarea rows={3} maxLength={4000} value={value} onChange={e=>{check(false);setValue(e.target.value)}}/></label>}
    <p className="muted">Если слова не разобрать, закройте окно без сохранения. {latest?'После правки потребуется проверка карточки. Дозвон будет приостановлен.':'Правка архивного разговора сохранит текущую карточку. Запрет на звонки действует для всего номера.'} Запись и предыдущая версия сохранятся.</p>
    <label className="check"><input type="checkbox" checked={checked} onChange={e=>check(e.target.checked)}/>{background?'Я прослушал фрагмент. Слов этого участника здесь нет.':'Я прослушал фрагмент и сверил слова.'}</label>
    {error&&<p className="jr-problem" role="alert">{error}</p>}
    <button className="btn primary" disabled={!reviewable||busy||!checked||(!background&&!value.trim())} onClick={verify}>{busy?<Spin/>:<Check size={16}/>}{background?'Подтвердить отсутствие слов':'Подтвердить текст'}</button>
  </Dialog>}
 </section>
}

// A manual review starts while the app is on its slow, idle polling interval.
// Read the first stage promptly, even if the user switches tabs during the POST.
async function reviewRequest(path:string,body:unknown,refresh:()=>Promise<void>){
 const initial=setTimeout(()=>void refresh(),450)
 try { await api(path,body) }
 finally {
  clearTimeout(initial)
  await refresh()
 }
}

export function LocalReview({call,refresh,latest}:{call:Call,refresh:()=>Promise<void>,latest:boolean}){
 const [busy,working]=useState(false)
 const [error,warn]=useState('')
 const [done,saved]=useState(false)
 if(!call.giga||call.source!=='platform'||call.status!=='answered'||!call.ended||call.edited||
   !call.transcriptState||!call.transcript.some(l=>l.speaker==='user'&&l.source!=='local')||
   !call.contactId||!call.recording||call.result?.refusal!=='active'||call.result.action!=='manager_review'||
   call.analysis&&call.analysis.model!=='local-evidence-v1'||!call.analysis&&(call.result.items.length||call.result.stageId||
     call.result.callbackAt||Object.values(call.result.fields).some(f=>f.value!=null)))return null
 const pending=busy||!!call.analysisProgress
 async function run(){
  if(pending)return
  working(true);warn('');saved(false)
  try{
   await reviewRequest('calls/'+call.id+'/local-review',{analysisAt:call.analysisAt??null},refresh)
   saved(true)
  }catch(e){warn(err(e))}finally{working(false)}
 }
 return <div className="jr-local-review">
  <button type="button" className="btn small" disabled={pending} onClick={run}>
    {pending?<Spin/>:null}{call.analysis?'Повторить разбор по записи':'Разобрать по записи'}</button>
  {error?<p role="alert" className="jr-problem">{error}</p>:<p role="status">{pending?'Идёт анализ…':
   done?'Разбор сохранён. Проверьте условия и источники.':latest?'Обновит данные карточки. Условия останутся на проверке.':
    'Обновит только этот звонок. Текущая карточка сохранится.'}</p>}
 </div>
}

export function Reanalyze({call,refresh}:{call:Call,refresh:()=>Promise<void>}){
 const [open,show]=useState(false)
 const [busy,working]=useState(false)
 const [error,warn]=useState('')
 if(call.giga||call.gigaSpeechkit||call.source!=='platform'||call.status!=='answered'||!call.contactId||!call.ended||call.edited||!call.recording||!call.transcriptState||call.result?.action!=='manager_review'||
    call.result.refusal!=='active'||!call.transcript.some(l=>l.speaker==='user'))return null
 const partial=!call.transcriptState.complete
 if(partial&&!call.analysis?.localBackup&&(call.analysis?.status==='completed'||call.result.items.length||call.result.stageId||call.result.callbackAt||
    Object.values(call.result.fields).some(f=>f.value!=null)))return null
 const provider=call.yandexOnly?'yandex':'openai'
 const firstYandex=call.yandexOnly&&(!call.analysis||call.analysis.localBackup&&call.analysis.status==='completed')
 const pending=busy||!!call.analysisProgress
 async function run(){
  if(pending)return
  working(true);warn('')
  try{
   await reviewRequest('calls/'+call.id+'/analyze',{provider,consent:true,analysisAt:call.analysisAt??null,partial},refresh)
   show(false)
  }catch(e){warn(err(e))}finally{working(false)}
 }
 return <div className="jr-verify"><button className="btn small" disabled={pending} onClick={()=>{warn('');show(true)}}>
   {firstYandex?'Разобрать в Яндексе':call.yandexOnly?'Повторить разбор в Яндексе':'Повторить разбор'}</button>
  {open&&<Dialog title={firstYandex?'Разбор в Яндексе':'Повторный разбор'} locked={busy} onClose={()=>show(false)}>
   {call.yandexOnly?<p>Яндекс получит текст реплик и схему полей для одного платного разбора. Аудио останется в CRM. OpenAI отключён. Расходы сверх гранта спишут с платёжного аккаунта.</p>:
    <p>Текст разговора, схема и доступные данные инструментов будут переданы в OpenAI. Запрос оплачивается по тарифу API.</p>}
   <p>{partial?'В тексте есть пропуски. Результат останется на проверке, дозвон на паузе. ':'Карточка обновится. '}Предыдущая версия сохранится. Звонки и внешние действия не запустятся.</p>
   {error&&<p className="jr-problem" role="alert">{error}</p>}
   <div className="end"><button className="btn" disabled={busy} onClick={()=>show(false)}>Отмена</button>
    <button className="btn primary" disabled={pending} onClick={run}>{pending?<><Spin/>Идёт анализ…</>:'Подтверждаю расходы'}</button></div>
  </Dialog>}
 </div>
}

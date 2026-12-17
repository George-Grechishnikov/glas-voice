import {lstatSync,readFileSync,existsSync} from 'node:fs'
import {join} from 'node:path'
import {one,all,write,put,pool,recordings} from './store.ts'
import {ensure,ensureVoice,ensureSpeechkit,contact,id,now,review,inWindow,nextContact,Problem} from './domain.ts'
import {dial,phoneStatus,voiceStatus} from './telephony.ts'
import {asGap,mergeLines,markGaps,recover,checkedResult} from './transcript.ts'
import {analyze,isDoNotCall} from './analysis.ts'
import {procurement,supplierSpeech} from './commercial.ts'
import {instructions} from './dialogue.ts'
export {instructions} from './dialogue.ts'
import {toolDefs,executeTool,executeAfter} from './tools.ts'
import {LAB} from './history.ts'
import type {Config,Call,Contact,Campaign,State,PhoneStatus} from '../shared.ts'
import {elevenMissing,omniMissing,voiceProblem} from '../shared.ts'
export const destination='sip:labuser'
let active:{call:Call,abort:AbortController}|undefined
let starting:{id:string,abort:AbortController}|undefined
let phone:PhoneStatus={online:false,busy:false,registered:false,callerIds:[],extension:'labuser',detail:'Проверяем связь',elevenConfigured:false,omniConfigured:false}
let until=0
let checking:Promise<PhoneStatus>|undefined
export async function status(refresh=false) {
 if(checking)return checking
 if(!refresh&&Date.now()<until)return phone
 checking=phoneStatus().then(r=>(phone=r)).catch(()=>(phone={online:false,registered:false,busy:false,callerIds:[],extension:'labuser',detail:'Стенд не отвечает',...voiceStatus()})).finally(()=>{until=Date.now()+4500;checking=undefined})
 return checking
}
export function audioPath(call:Call){return join(recordings,call.id+'.wav')}
export function analysisKey(){
 if(process.env.OPENAI_ANALYSIS_API_KEY?.trim())return process.env.OPENAI_ANALYSIS_API_KEY.trim()
 try{
  const path=join(LAB,'.runtime/openai.key'),stat=lstatSync(path)
  if(stat.isFile()&&!(stat.mode&0o077)&&stat.uid===process.getuid?.())return readFileSync(path,'utf8').trim()
 }catch{}
 return ''
}
export function transcriptionHints(c:Config){
 const grain=c.fields.some(f=>f.id==='culture')&&c.fields.some(f=>f.id==='vat')
 const vocabulary=grain?['зерно','ячмень','пшеница','кукуруза','подсолнечник','рожь','соя','рапс','тонна','рублей за тонну','НДС','протеин','клейковина','влажность','натура','сорная примесь','самовывоз','отгрузка']:[]
 return {context:['Телефонный разговор на русском языке.',c.manager,c.name,'Термины: '+vocabulary.join(', ')].join(' '),
   keywords:[...vocabulary,...c.fields.map(f=>f.label)]}
}
export async function state():Promise<State>{
 const [campaigns,contacts,calls,p]=await Promise.all([all('campaigns'),all('contacts'),all('calls'),status()])
 if(active){const i=calls.findIndex(x=>x.id===active?.call.id);if(i>=0)calls[i]=structuredClone(active.call)}
 return {campaigns,contacts,calls:calls.sort((a,b)=>Date.parse(b.started)-Date.parse(a.started)),phone:p,active:active?.call.id??null}
}
export function stop(callId:string){
 if(starting?.id===callId){starting.abort.abort();return}
 ensure(active?.call.id===callId,'Активного звонка нет',409)
 active.abort.abort()
}
export function current(){return active?.call.id??starting?.id}
export async function startCall(campaignId:string,request:string,kind:'once'|'auto'|'due',version:number,speechkit=false,yandexOnly=false){
 ensure(!yandexOnly||speechkit&&kind==='once','YandexGPT доступен только для одного теста со SpeechKit.',409)
 // Reserve synchronously, before the status check or the transaction yields.
 // This also lets shutdown cancel a pending request before AMI origination.
 ensure(!active&&!starting,'Линия занята',409)
 const launch={id:id(),abort:new AbortController()}
 starting=launch
 try{return await openCall(launch,campaignId,request,kind,version,speechkit,yandexOnly)}
 finally{starting=undefined}
}
async function openCall(launch:{id:string,abort:AbortController},campaignId:string,request:string,kind:'once'|'auto'|'due',version:number,speechkit:boolean,yandexOnly:boolean){
 const p=await status(true)
 ensure(!launch.abort.signal.aborted,'Вызов отменён',409)
 const record=await write(async q=>{
  ensure(!active,'Линия занята',409)
  const c=await one('campaigns',campaignId,q)
  ensure(c.version===version && c.version>0,'Обновите опубликованную версию',409)
  // Never consume an attempt or re-arm retries with a missing synthesizer.
  ensureVoice(c.config,p)
  if(speechkit)ensureSpeechkit(c.config,p,kind,yandexOnly)
  ensure(p.online&&p.registered&&!p.busy&&p.extension==='labuser','Откройте Linphone на iPhone в сети стенда. Линия должна быть свободна.',409)
  // A pause may have committed between tick's scan and the SIP health check.
  // Recheck under the same advisory transaction lock as POST /pause.
  if(kind==='due')ensure(!c.paused,'Кампания на паузе. Автоматический повтор отложен.',409)
  ensure(p.callerIds.includes(c.config.phone.callerId),'Исходящая линия недоступна')
  const rows=await all('contacts',q)
  let person=rows.find(x=>x.campaignId===campaignId&&x.phone===destination)
  ensure(!rows.some(x=>x.phone===destination && x.result && x.result.refusal!=='active'),'Этот контакт в базе отказов. Дозвон запрещён.',409)
  const denied=await q.query("select 1 from calls where doc->>'phone'=$1 and doc->'result'->>'refusal' in ('refused_do_not_call','refused_non_target') limit 1",[destination])
  ensure(!denied.rowCount,'В истории есть отказ. Дозвон запрещён.',409)
  if(kind==='due'){
    ensure(person && person.authorizedVersion===c.version&&!person.paused&&person.scheduled&&request===person.id+'-'+person.scheduled&&Date.parse(person.scheduled)<=Date.now()&&person.attempts<c.config.phone.attempts,'Задание очереди изменилось',409)
  }
  if(kind==='once'&&person?.scheduled&&!person.paused&&person.authorizedVersion===c.version){
   throw new Problem('На эту линию уже назначен автоповтор. Дождитесь его или отмените план в разделе «Телефония».',409)
  }
  if(kind!=='once')ensure(inWindow(c.config,new Date()),'Сейчас вне рабочего окна')
  if(!person)person=contact(c.id,'',destination)
  // A technical failure must not hide the last actual conversation.
  const previous=(await q.query(`select doc from calls where doc->>'contactId'=$1
    and doc->>'status'='answered' and doc->>'ended' is not null
    and jsonb_array_length(doc->'transcript')>0 order by created desc limit 1`,[person.id])).rows[0]?.doc as Call|undefined
  const call:Call={id:launch.id,campaignId,version:c.version,contactId:person.id,company:person.company,phone:destination,
   ...(yandexOnly?{yandexOnly:true}:{}),
   schema:{fields:c.config.fields,stages:c.config.stages,timezone:c.config.phone.timezone},
   started:now(),ended:null,durationMs:0,recording:false,transcript:[],status:'dialing',tools:[],metrics:{},result:null,source:'platform',profile:c.config.phone.voice??'marin'}
  const accepted=await q.query('insert into requests values ($1,$2) on conflict do nothing',[request,call.id])
  ensure(accepted.rowCount,'Попытка уже обработана',409)
  if(kind==='auto'&&c.paused){
   c.paused=false
   await put('campaigns',c,q)
  }
  person={...person,nextAction:undefined,lastCallId:call.id,attempts:kind==='due'?person.attempts+1:1,paused:kind==='once',status:'dialing',
   scheduled:kind==='once'?person.scheduled:null,authorizedVersion:kind==='once'?undefined:c.version}
  await put('contacts',person,q);await put('calls',call,q)
  ensure(!launch.abort.signal.aborted,'Вызов отменён',409)
  return {call,c,person,previous,speechkit}
 })
 const abort=launch.abort
 active={call:record.call,abort}
 void run(record,abort.signal).catch(e=>console.error('Не завершена обработка звонка',e?.code||'call_error')).finally(()=>{active=undefined;until=0})
 return {id:record.call.id}
}
async function run({call,c,person,previous,speechkit}:{call:Call,c:Campaign,person:Contact,previous?:Call,speechkit:boolean},signal:AbortSignal){
 // Keep the published version intact. REST endpoints and after-call webhooks
 // are out of scope for a Yandex-only test. Local KB search remains available.
 const config=call.yandexOnly?{...c.config,tools:[]}:c.config
 let save=Promise.resolve()
 const inFlight=new Set<ReturnType<typeof executeTool>>()
 let endedAt:string|undefined
 let accepting=true
 let conflict:{after:number,fresh:boolean,reader:string}|undefined
 let mediaStart=0
 function persist(){
  const data=structuredClone(call)
  save=save.then(()=>put('calls',data)).catch(()=>console.error('Ошибка сохранения события'))
 }
 // The user can stop, pause, re-plan or publish during local synthesis setup.
 // Recheck the committed version and consent before the PBX gets an originate.
 async function stillAuthorized(){
  if(signal.aborted||active?.call.id!==call.id)return false
  return write(async q=>{
   const current=await one('campaigns',c.id,q)
   if(current.version!==call.version)return false
   const rows=await all('contacts',q)
   if(rows.some(x=>x.phone===destination&&x.result&&x.result.refusal!=='active'))return false
   const live=rows.find(x=>x.id===person.id)
   if(!live||live.phone!==destination||live.lastCallId!==call.id||
      live.paused!==person.paused||live.scheduled!==person.scheduled||
      live.authorizedVersion!==person.authorizedVersion)return false
   // A single, explicitly confirmed internal test doesn't enable the scheduler.
   return !person.authorizedVersion||(!current.paused&&inWindow(config,new Date()))
  })
 }
 try{
  const response=await dial({id:call.id,callerId:config.phone.callerId,voice:config.phone.voice??'marin',instructions:instructions(config,call.yandexOnly?undefined:previous,call.company),
   ...(speechkit?{speechkit:true}:{}),
   ...(call.yandexOnly?{yandexOnly:true}:{}),
   ...(procurement(config)?{speechGuard:supplierSpeech,stopRequested:isDoNotCall}:{}),
   tools:toolDefs(config),recordingPath:audioPath(call),transcriptionHints:transcriptionHints(config),signal,
   onEvent(event,d){
    if(event==='end'){endedAt=typeof d.endedAt==='string'?d.endedAt:now();return}
    if(event==='transcript_gap'){
     const gap=asGap(d)
     if(accepting&&gap){(call.transcriptState??={gaps:[],complete:false}).gaps.push(gap);persist()}
     return
    }
    if(!accepting)return
    if(event==='answered')mediaStart=performance.now()
    if(['answered','ringing','dialing'].includes(event))call.status=event as Call['status']
    else if(event==='transcript'&&typeof d.text==='string'&&(d.speaker==='assistant'||d.speaker==='user'))call.transcript=mergeLines(call.transcript,[{speaker:d.speaker,text:d.text,ms:Number(d.ms)}])
    else return
    persist()
   },
   async onTool(name,args,toolCallId){
    if(call.yandexOnly&&name!=='search_kb')return {ok:false,error:'Внешние действия отключены'}
    if(!accepting||signal.aborted||config.tools.some(x=>x.name===name&&x.trigger==='after'))return {ok:false,error:'Операция недоступна'}
    const tool=config.tools.find(t=>t.enabled&&t.name===name)
    const transaction=tool&&tool.method!=='GET'
    if(transaction&&conflict){
     const turns=call.transcript.filter(t=>t.ms>conflict!.after)
     const last=turns.at(-1),question=turns.at(-2)
     if(!conflict.fresh||question?.speaker!=='assistant'||last?.speaker!=='user'||
        !/^(?:да|подтверждаю|согласен|согласна|верно|подходит|хорошо|всё верно)[.!, ]*$/iu.test(last.text.trim())){
       const denial={id:toolCallId,name,at:now(),ok:false,status:409,args:{},result:null,
        error:conflict.fresh?'Озвучьте новые условия и получите отдельное явное согласие.':'Обновите варианты через настроенный GET и заново согласуйте условия.'}
       call.tools.push(denial);persist()
       return denial
     }
     conflict=undefined
    }
    const task=executeTool(pool,config,call.id,name,args,toolCallId)
    inFlight.add(task)
    try {
     const entry=await task
     if(transaction&&entry.status===409){
      const refresh=entry.result as {status?:number,options?:unknown}|null
      conflict={after:performance.now()-mediaStart,fresh:refresh?.status===200&&refresh.options!=null,reader:tool.refreshTool}
     }else if(conflict&&tool?.method==='GET'&&entry.ok&&[tool.id,tool.name].includes(conflict.reader)){
       conflict={...conflict,after:performance.now()-mediaStart,fresh:true}
     }
     if(!call.tools.some(t=>t.id===entry.id))call.tools.push(entry)
     if(accepting)persist()
     return entry
    } finally {inFlight.delete(task)}
   }
  },stillAuthorized)
  accepting=false
  endedAt??=now()
  const dropped=call.status==='answered'&&response.status!=='answered'
  call.status=dropped?'answered':response.metrics.reason==='sip_rejected'?'rejected':response.status
  call.transcript=mergeLines(call.transcript,response.transcript)
  call.metrics=response.metrics
  if(dropped){call.metrics.sessionInterrupted=true;call.error='Связь прервалась. Сохранены полученные реплики.'}
  if(call.profile==='elevenlabs'&&String(response.metrics.reason).startsWith('eleven_')){
   call.error=response.metrics.reason==='eleven_unavailable'?elevenMissing:
    'ElevenLabs не смог озвучить реплику. Проверьте подключение, доступ к голосу и остаток кредитов.'
   if(call.status==='answered')call.metrics.sessionInterrupted=true
  }
  if(call.profile==='omni'&&String(response.metrics.reason).startsWith('omni_')){
   call.error=response.metrics.reason==='omni_unavailable'?omniMissing:
    'Прервалась озвучка голосом «Локальный голос». Проверьте OmniVoice на Mac.'
   if(call.status==='answered')call.metrics.sessionInterrupted=true
  }
  if(call.yandexOnly&&String(response.metrics.reason).startsWith('yandex')){
   call.error=response.metrics.reason==='yandex_dialog_failed'
    ?'YandexGPT не смог продолжить диалог. Проверьте доступную запись и текст в журнале.'
    :'Проверьте доступ к YandexGPT. Автоматическое переключение на другой сервис отключено.'
   if(call.status==='answered')call.metrics.sessionInterrupted=true
  }
  if(speechkit&&String(response.metrics.reason).startsWith('speechkit_')){
   call.error=response.metrics.reason==='speechkit_unavailable'?'Проверьте настройку SpeechKit на Mac.':
    'Прервалась обработка речи SpeechKit. Запись и доступный текст можно проверить в журнале.'
   if(call.status==='answered')call.metrics.sessionInterrupted=true
  }
  if(response.metrics.reason==='authorization_changed')call.error='Не удалось подтвердить разрешение на звонок после подготовки голоса. Набор отменён.'
  if(call.status==='answered')markGaps(call)
  call.durationMs=response.durationMs
  call.recording=existsSync(audioPath(call))
  if(call.status==='answered'&&call.recording&&call.metrics.recording===false)call.error='Сохранилась только часть аудио. Проверьте запись вручную.'
  if(call.status==='rejected')call.error='Абонент отклонил вызов (Q.850, причина 21). Повтор отключён.'
  if(call.status==='answered'&&!call.recording)call.error='Не удалось сохранить аудио'
  if(signal.aborted)call.error='Вызов остановлен оператором'
  // An HTTP tool can still be completing after the caller hung up. Finish
  // collecting its actual outcome before analysis or the final DB update.
  await Promise.allSettled(inFlight)
  if(call.status==='answered'){
    persist()
    await save
    if(!signal.aborted)await recover(call,audioPath(call),signal)
    persist()
    // Analyze a completed snapshot, but keep the live record open until the
    // final transaction so recovery can detect an interrupted analysis.
    const key=call.yandexOnly || signal.aborted || !call.transcript.some(t=>t.speaker==='user') ? '' : analysisKey()
    // The local fallback still detects a do-not-call request after manual stop.
    call.result=checkedResult(call,await analyze(config,{...call,ended:endedAt},key,signal,r=>{call.analysis=r}))
    call.analysisAt=now()
    if(signal.aborted&&call.result.refusal==='active')call.result=review('Вызов остановлен оператором')
  }
 }catch(e){
   accepting=false
   await Promise.allSettled(inFlight)
   if(call.status!=='answered')call.status='failed'
   call.error=e instanceof Problem?e.message:'Сеанс прерван. Проверьте соединение и настройки.'
   if(call.status==='answered'){
    call.metrics.sessionInterrupted=true
    call.recording=existsSync(audioPath(call))
    call.transcriptState={...call.transcriptState,gaps:call.transcriptState?.gaps??[],complete:false}
    call.result=review(call.error)
   }
 }
 call.ended=endedAt??now()
 if(!call.yandexOnly&&!signal.aborted&&call.transcriptState?.complete&&call.recording&&call.result?.action!=='manager_review' && call.status==='answered'&&call.transcript.some(t=>t.speaker==='user')&&['phone_closed','end_call','time_limit','silence_timeout'].includes(String(call.metrics.reason))){
  try{call.tools.push(...await executeAfter(pool,config,call))}catch{call.error='Не удалось подтвердить webhook'}
 }
 await save
 await write(async q=>{
   const live=await one('contacts',person.id,q)
   await put('calls',call,q)
   if(live.lastCallId!==call.id)return
   const next=nextContact(config,live,call)
   // A manually edited schedule is authoritative, even if it changed while a
   // REST lookup or post-call analysis was running. Never re-arm it here.
   if(live.paused && (live.scheduled!==null || !person.paused)){
    next.scheduled=live.scheduled
    if(live.nextAction)next.nextAction=live.nextAction
    else if(live.scheduled)next.nextAction='schedule_date'
   }
   if(call.transcriptState&&!call.transcriptState.complete){next.scheduled=null;next.nextAction='manager_review';next.paused=true}
   if(next.result&&next.result.refusal!=='active'){next.scheduled=null;next.nextAction='manager_review'}
   if(signal.aborted||!live.authorizedVersion||live.paused||live.authorizedVersion!==(await one('campaigns',c.id,q)).version)next.paused=true
   if(signal.aborted&&!live.scheduled){next.scheduled=null;next.nextAction='manager_review'}
   if(next.paused)delete next.authorizedVersion
   await put('contacts',next,q)
   if(call.result&&call.result.refusal!=='active'){
    await q.query("update contacts set doc=(doc-'authorizedVersion') || jsonb_build_object('paused',true,'scheduled',null,'nextAction','manager_review') where doc->>'phone'=$1",[call.phone])
   }
 })
}
let scanning=false
export async function tick(){
 if(active||starting||scanning)return
 scanning=true
 try{
  const due=(await pool.query("select doc from contacts where doc->>'paused'='false' and doc->>'scheduled' is not null and doc->>'phone'=$1 order by doc->>'scheduled'",[destination])).rows
  for(const row of due){
    const c=row.doc as Contact
    if(!c.authorizedVersion||!c.scheduled||Date.parse(c.scheduled)>Date.now())continue
    const campaign=await one('campaigns',c.campaignId)
    if(campaign.paused||campaign.version!==c.authorizedVersion||c.attempts>=campaign.config.phone.attempts)continue
    if(voiceProblem(campaign.config.phone.voice,voiceStatus()))continue
    if(!inWindow(campaign.config,new Date()))continue
    if(!((await status()).registered))break
    await startCall(c.campaignId,c.id+'-'+c.scheduled,'due',c.authorizedVersion)
    break
  }
 }catch(e){if(!(e instanceof Problem))console.error('Ошибка очереди')}finally{scanning=false}
}

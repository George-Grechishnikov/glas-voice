import {lstatSync,readFileSync,existsSync} from 'node:fs'
import {join} from 'node:path'
import {one,all,write,put,pool,recordings,blockedNumber,pauseNumber} from './store.ts'
import {ensure,ensureVoice,ensureSpeechkit,ensureGiga,contact,id,now,review,inWindow,nextContact,stageForAttempt,Problem} from './domain.ts'
import {dial,phoneStatus,voiceStatus} from './telephony.ts'
import {asGap,mergeLines,markGaps,recover,checkedResult} from './transcript.ts'
import {analyze,isDoNotCall,recipientRefusal,withConversationDecline} from './analysis.ts'
import {endConversation} from './refusal-language.ts'
import {analyzeYandex} from './yandex-analysis.ts'
import {withCallback,planCallback,dueAppointment,dueGigaRetry,clearPlan} from './follow-up.ts'
import {reviewRecording} from './local-review.ts'
import {procurement,supplierSpeech,readbackParts,unavailableMessenger} from './commercial.ts'
import {instructions,procurementOpening,procurementTurn,yandexInstructions} from './dialogue.ts'
import {conversationFor,styleAvailable} from './live-conversation.ts'
import {situationGuide} from './situations.ts'
import {activeLesson} from './training.ts'
export {instructions} from './dialogue.ts'
import {toolDefs,executeTool,executeAfter} from './tools.ts'
import {LAB} from './history.ts'
import type {Config,Call,Contact,Campaign,State,PhoneStatus,CampaignVoice} from '../shared.ts'
import {isCampaignVoice,voiceMissing,voiceName,voiceProblem} from '../shared.ts'
export const destination='sip:labuser'
let active:{call:Call,abort:AbortController}|undefined
let starting:{id:string,abort:AbortController}|undefined
let phone:PhoneStatus={online:false,busy:false,registered:false,callerIds:[],extension:'labuser',detail:'Проверяем связь',evaConfigured:false,omniConfigured:false}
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
export async function startCall(campaignId:string,request:string,kind:'once'|'auto'|'due',version:number,speechkit=false,yandexOnly=false,yandexAnalysis=false,gigaVoice?:CampaignVoice,callbackOptIn=false,retryOptIn=false){
 ensure(!retryOptIn||kind==='auto'&&isCampaignVoice(gigaVoice),'Нужно отдельное разрешение на серию звонков с выбранным голосом.')
 ensure(!callbackOptIn||(kind==='once'||retryOptIn)&&gigaVoice!==undefined,'Нужно согласие на перезвон с выбранным голосом.')
 if(gigaVoice!==undefined)ensure(isCampaignVoice(gigaVoice)&&(kind==='once'||retryOptIn)&&!yandexOnly&&!yandexAnalysis,'Несовместимые настройки GigaChat.',409)
 ensure(!yandexAnalysis||yandexOnly,'Разбор Яндексом недоступен для этого маршрута.',409)
 ensure(!yandexOnly||speechkit&&kind==='once','YandexGPT доступен только для одного теста со SpeechKit.',409)
 // Reserve synchronously, before the status check or the transaction yields.
 // This also lets shutdown cancel a pending request before AMI origination.
 ensure(!active&&!starting,'Линия занята',409)
 const launch={id:id(),abort:new AbortController()}
 starting=launch
 try{return await openCall(launch,campaignId,request,kind,version,speechkit,yandexOnly,yandexAnalysis,gigaVoice,callbackOptIn,retryOptIn)}
 finally{starting=undefined}
}
async function openCall(launch:{id:string,abort:AbortController},campaignId:string,request:string,kind:'once'|'auto'|'due',version:number,speechkit:boolean,yandexOnly:boolean,yandexAnalysis:boolean,gigaVoice:CampaignVoice|undefined,callbackOptIn:boolean,retryOptIn:boolean){
 const p=await status(true)
 ensure(!launch.abort.signal.aborted,'Вызов отменён',409)
 const record=await write(async q=>{
  ensure(!active,'Линия занята',409)
  const c=await one('campaigns',campaignId,q)
  ensure(c.version===version && c.version>0,'Обновите опубликованную версию',409)
  ensure(p.online&&p.registered&&!p.busy&&p.extension==='labuser','Откройте Zoiper на iPhone в сети стенда. Линия должна быть свободна.',409)
  // A pause may have committed between tick's scan and the SIP health check.
  // Recheck under the same advisory transaction lock as POST /pause.
  if(kind==='due'||retryOptIn)ensure(!c.paused,'Кампания на паузе. Автоматический повтор отложен.',409)
  ensure(p.callerIds.includes(c.config.phone.callerId),'Исходящая линия недоступна')
  const rows=await all('contacts',q)
  let person=rows.find(x=>x.campaignId===campaignId&&x.phone===destination)
  ensure(!await blockedNumber(destination,q),'Номер в базе отказов. Дозвон запрещён.',409)
  ensure(kind==='once'||!person?.result?.conversationDeclined,'Собеседник завершил разговор. Автоповтор на паузе до решения менеджера.',409)
  if(kind==='due'){
    ensure(person && person.authorizedVersion===c.version&&!person.paused&&person.scheduled&&request===person.id+'-'+person.scheduled&&Date.parse(person.scheduled)<=Date.now()&&person.attempts<c.config.phone.attempts,'Задание очереди изменилось',409)
  }
  const job=kind==='due'?person?.callbackJob:undefined
  const retry=kind==='due'?person?.retryJob:undefined
  ensure(!job||!retry,'У контакта конфликтующие задания. Проверьте очередь.',409)
  if(job){
    ensure(person&&dueAppointment(c.config,person,c.version),'Запрос на перезвон просрочен или изменился.',409)
    const source=await one('calls',job.callId,q)
    ensure(person.planOverride===source.id||source.transcriptState?.complete&&
      !source.transcriptState.gaps.some(g=>!g.reviewed),'Проверьте расшифровку и разрешите перезвон вручную.',409)
    ensure(source.contactId===person.id&&source.campaignId===c.id&&source.version===c.version&&source.profile===job.voice&&
      source.result?.refusal==='active'&&!source.result.conversationDeclined&&source.ended,'Изменился исходный разговор.',409)
    if(job.route==='giga'||job.route==='giga-speechkit'){
      ensure(source.giga&&!!source.gigaSpeechkit===(job.route==='giga-speechkit'),'Нельзя менять маршрут перезвона.',409)
      speechkit=job.route==='giga-speechkit'
      gigaVoice=job.voice
    }else ensure(job.route==='realtime'&&!source.giga&&!source.yandexOnly,'Проверьте маршрут перезвона.',409)
  }else if(kind==='due'){
    ensure(person?.lastCallId,'Для повтора нужна исходная попытка.',409)
    const source=await one('calls',person.lastCallId,q)
    if(retry){
      ensure(dueGigaRetry(c,person,source),'Разрешение или маршрут повтора GigaChat изменились.',409)
      speechkit=retry.route==='giga-speechkit'
      gigaVoice=retry.voice
      retryOptIn=true
      callbackOptIn=source.callbackOptIn===true
    }else{
      // Lost GigaChat metadata must never fall back to another provider.
      ensure(!source.giga&&!source.yandexOnly&&source.campaignId===c.id&&source.contactId===person.id&&
        source.version===c.version&&source.ended,'Проверьте маршрут и версию исходной попытки.',409)
    }
  }
  if(gigaVoice)ensureGiga(p,kind,speechkit,!!job,retryOptIn)
  const effective=gigaVoice?{...c.config,phone:{...c.config.phone,voice:gigaVoice}}:c.config
  ensureVoice(effective,p)
  if(speechkit)ensureSpeechkit(effective,p,kind,yandexOnly,!!job,retryOptIn)
  if(kind!=='due'&&person?.scheduled&&!person.paused&&person.authorizedVersion===c.version){
   throw new Problem('На эту линию уже назначен автоповтор. Дождитесь его или отмените план в разделе «Телефония».',409)
  }
  if(kind!=='once')ensure(inWindow(c.config,new Date()),'Сейчас вне рабочего окна')
  if(!person)person=contact(c.id,'',destination)
  // A technical failure must not hide the last actual conversation.
  const previous=(await q.query(`select doc from calls where doc->>'contactId'=$1
    and doc->>'status'='answered' and doc->>'ended' is not null
    and jsonb_array_length(doc->'transcript')>0 order by created desc limit 1`,[person.id])).rows[0]?.doc as Call|undefined
  const call:Call={id:launch.id,campaignId,version:c.version,contactId:person.id,company:person.company,phone:destination,
   ...(gigaVoice?{giga:true,...(speechkit?{gigaSpeechkit:true}:{})}:{}),
   ...(callbackOptIn?{callbackOptIn:true}:{}),
   ...(retryOptIn?{retryOptIn:true}:{}),
   ...(retry?{retryFrom:retry.callId}:{}),
   ...(job?{callbackFrom:job.callId,callbackScheduled:person.scheduled!}:{}),
   ...(yandexOnly?{yandexOnly:true}:{}),
   ...(yandexAnalysis?{yandexAnalysis:true}:{}),
   schema:{fields:c.config.fields,stages:c.config.stages,timezone:c.config.phone.timezone},
   started:now(),ended:null,durationMs:0,recording:false,transcript:[],status:'dialing',tools:[],metrics:{},result:null,source:'platform',profile:effective.phone.voice}
  const accepted=await q.query('insert into requests values ($1,$2) on conflict do nothing',[request,call.id])
  ensure(accepted.rowCount,'Попытка уже обработана',409)
  if(kind==='auto'&&c.paused){
   c.paused=false
   await put('campaigns',c,q)
  }
  person={...person,nextAction:undefined,lastCallId:call.id,attempts:kind==='due'?person.attempts+1:1,paused:kind==='once',status:'dialing',
   scheduled:kind==='once'&&!person.callbackJob&&!person.retryJob?person.scheduled:null,authorizedVersion:kind==='once'?undefined:c.version,
   callbackJob:undefined,retryJob:undefined,stageOverride:stageForAttempt(person,call.id),
   planOverride:kind==='once'&&!person.callbackJob&&!person.retryJob&&person.scheduled?call.id:undefined}
  await put('contacts',person,q);await put('calls',call,q)
  ensure(!launch.abort.signal.aborted,'Вызов отменён',409)
  return {call,c:{...c,config:effective},person,previous,speechkit}
 })
 const abort=launch.abort
 active={call:record.call,abort}
 void run(record,abort.signal).catch(e=>console.error('Не завершена обработка звонка',e?.code||'call_error')).finally(()=>{active=undefined;until=0})
 return {id:record.call.id}
}
async function run({call,c,person,previous,speechkit}:{call:Call,c:Campaign,person:Contact,previous?:Call,speechkit:boolean},signal:AbortSignal){
 // No contact cards, supplier transcripts or tools are sent to GigaChat.
 // Only generic examples from the approved index can supplement the script.
 const textOnly=!!(call.giga||call.yandexOnly)
 const config=call.giga?{...c.config,tools:[],knowledge:[]}:call.yandexOnly?{...c.config,tools:[]}:c.config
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
   if(call.callbackScheduled&&Date.now()>=Date.parse(call.callbackScheduled)+60_000)return false
   const rows=await all('contacts',q)
   if(await blockedNumber(destination,q))return false
   const live=rows.find(x=>x.id===person.id)
   if(!live||live.phone!==destination||live.lastCallId!==call.id||
      live.paused!==person.paused||live.scheduled!==person.scheduled||
      live.authorizedVersion!==person.authorizedVersion)return false
   if(call.retryOptIn&&(live.paused||live.planOverride||live.authorizedVersion!==call.version||
      live.attempts!==person.attempts||live.attempts>config.phone.attempts||live.result?.conversationDeclined))return false
   // A single, explicitly confirmed internal test doesn't enable the scheduler.
   return !person.authorizedVersion||(!current.paused&&inWindow(config,new Date()))
  })
 }
 try{
  // Use the same text-only policy for the stock procurement campaign on
  // both engines. Never import an earlier supplier's terms into this test.
  const guided=procurement(config)&&(textOnly||speechkit&&styleAvailable(c.config))
  const lesson=guided&&textOnly&&styleAvailable(c.config)?await activeLesson(call):undefined
  const situations=call.giga&&guided?situationGuide(c.config,lesson?.choose,true):undefined
  const verifyRecipient=guided&&styleAvailable(c.config)
  const voice=config.phone.voice
  ensure(isCampaignVoice(voice)&&voice===call.profile,'Обновите голос в версии кампании.',409)
  const response=await dial({id:call.id,callerId:config.phone.callerId,voice,
   instructions:guided?yandexInstructions(config,call.giga?undefined:call.company):instructions(config,textOnly?undefined:previous,call.giga?undefined:call.company),
   ...(call.giga?{giga:true}:{}),
   ...(speechkit?{speechkit:true}:{}),
   ...(call.yandexOnly?{yandexOnly:true}:{}),
   ...(guided?{openingNotice:procurementOpening(c.config)}:{}),
   ...(verifyRecipient?{verifyRecipient:true,localOpeningNotice:procurementOpening(c.config,call.company)}:{}),
   ...(procurement(config)?{speechGuard:(phrase,user)=>supplierSpeech(phrase,user,voice),speechParts:readbackParts,stopRequested:isDoNotCall,endConversation,
     ...(guided?{unavailableAction:unavailableMessenger,turnGuidance:procurementTurn,turnFocus:situations?.focus??conversationFor(c.config,lesson?.choose,!call.giga)}:{})}:{}),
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
    if(call.giga||call.yandexOnly&&name!=='search_kb')return {ok:false,error:'Внешние действия отключены'}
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
  if(situations)Object.assign(call.metrics,situations.metrics())
  if(lesson)Object.assign(call.metrics,{localModelVersion:lesson.version,localModelMatches:lesson.matches})
  if(dropped){call.metrics.sessionInterrupted=true;call.error='Связь прервалась. Сохранены полученные реплики.'}
  if(String(response.metrics.reason).startsWith('omni_')){
   call.error=response.metrics.reason==='omni_unavailable'?voiceMissing(voice):
    'Прервалась озвучка голосом «'+voiceName(voice)+'». Проверьте OmniVoice на Mac.'
   if(call.status==='answered')call.metrics.sessionInterrupted=true
  }
  if(call.giga&&String(response.metrics.reason).startsWith('giga')){
   call.error=String(response.metrics.reason).startsWith('gigaam')?
    'Не удалось обработать речь в GigaAM-v4 на Mac.':'GigaChat Pro недоступен. Проверьте проект и доступ к модели.'
   if(call.status==='answered')call.metrics.sessionInterrupted=true
  }
  if(call.yandexOnly&&String(response.metrics.reason).startsWith('yandex')){
   call.error=response.metrics.reason==='yandex_dialog_failed'
    ?'YandexGPT не смог продолжить диалог. Проверьте доступную запись и текст в журнале.'
    :'Проверьте доступ к YandexGPT. Автоматическое переключение на другой сервис отключено.'
   if(call.status==='answered')call.metrics.sessionInterrupted=true
  }
  if(speechkit&&String(response.metrics.reason).startsWith('speechkit_')){
   call.error=response.metrics.reason==='speechkit_unavailable'?'Не удалось подключиться к SpeechKit. Набор отменён. Проверьте сеть и настройки SpeechKit на Mac.':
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
    const recovery=signal.aborted?Promise.resolve():recover(call,audioPath(call),signal)
    if(call.yandexOnly&&call.yandexAnalysis){
      // Only the original stream goes to Yandex. The verifier waits for
      // recovery to flag missing speech before accepting any readback.
      const report:Pick<Call,'analysis'>={}
      const [attempt]=await Promise.all([
        analyzeYandex(config,{...call,ended:endedAt},signal,r=>{report.analysis=r},recovery),recovery
      ])
      call.analysis=report.analysis
      call.result=checkedResult(call,attempt)
    }else if(call.giga&&!signal.aborted){
      await recovery
      persist()
      // Processing stays local for both GigaChat routes. Use the exact
      // published field schema, source lines and final media timestamps.
      if(!signal.aborted){
        const draft=await reviewRecording(config,{...call,ended:endedAt},audioPath(call),signal)
        call.result=draft.result
        call.analysis=draft.analysis
      }
      else call.result=recipientRefusal(config,call)??review('Вызов остановлен оператором')
    }else{
      await recovery
      persist()
      const key=textOnly || signal.aborted || !call.transcript.some(t=>t.speaker==='user') ? '' : analysisKey()
      call.result=checkedResult(call,await analyze(config,{...call,ended:endedAt},key,signal,r=>{call.analysis=r}))
    }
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
    call.result=recipientRefusal(config,call)??review(call.error)
   }
 }
 call.ended=endedAt??now()
 if(call.result){
   // Check the final transcript even when the generation, recording or
   // post-call extractor was cancelled. No callback may trump a refusal.
   const denial=recipientRefusal(config,call)
   if(denial&&call.result.refusal==='active')call.result=denial
   else call.result=signal.aborted?withConversationDecline(call,call.result):withCallback(config,call,call.result)
 }
 if(!textOnly&&!signal.aborted&&call.transcriptState?.complete&&call.recording&&call.result?.action!=='manager_review' && call.status==='answered'&&call.transcript.some(t=>t.speaker==='user')&&['phone_closed','end_call','time_limit','silence_timeout'].includes(String(call.metrics.reason))){
  try{call.tools.push(...await executeAfter(pool,config,call))}catch{call.error='Не удалось подтвердить webhook'}
 }
 await save
 await write(async q=>{
   const live=await one('contacts',person.id,q)
   await put('calls',call,q)
   if(live.lastCallId!==call.id){
     if(call.result&&call.result.refusal!=='active')await pauseNumber(call.phone,q)
     return
   }
   const next=nextContact(config,live,call)
   const manual=live.planOverride===call.id
   if(call.transcriptState&&!call.transcriptState.complete)clearPlan(next)
   if(!signal.aborted&&!manual){
     const current=await one('campaigns',c.id,q)
     const authorized=current.version===call.version&&
       (!!call.callbackOptIn||!live.paused&&live.authorizedVersion===call.version&&!call.callbackFrom)
     planCallback(config,next,call,authorized)
     if(!next.callbackJob&&(!live.authorizedVersion||live.paused||live.authorizedVersion!==current.version))next.paused=true
   }
   if(signal.aborted)clearPlan(next)
   if(manual){
     next.scheduled=live.scheduled
     next.nextAction=live.nextAction??(live.scheduled?'schedule_date':'manager_review')
     next.paused=true
   }
   if(next.result&&(next.result.refusal!=='active'||next.result.conversationDeclined))clearPlan(next)
   if(next.paused)delete next.authorizedVersion
   await put('contacts',next,q)
   if(call.result&&call.result.refusal!=='active')await pauseNumber(call.phone,q)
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
    if(!c.authorizedVersion||!c.scheduled||Date.parse(c.scheduled)>Date.now()||c.result?.conversationDeclined)continue
    if(await blockedNumber(c.phone))continue
    const campaign=await one('campaigns',c.campaignId)
    if(c.callbackJob&&Date.now()>=Date.parse(c.scheduled)+60_000){
      await write(async q=>{
        const live=await one('contacts',c.id,q)
        if(!live.paused&&live.scheduled===c.scheduled&&live.callbackJob?.callId===c.callbackJob?.callId&&live.callbackJob){
          live.paused=true
          live.callbackJob.hold='Время прошло. Требуется новое время.'
          delete live.authorizedVersion
          await put('contacts',live,q)
        }
      })
      continue
    }
    if(campaign.paused||campaign.version!==c.authorizedVersion||c.attempts>=campaign.config.phone.attempts)continue
    const voices=voiceStatus()
    if(voiceProblem(c.callbackJob?.voice??c.retryJob?.voice??campaign.config.phone.voice,voices))continue
    if(c.retryJob&&(!voices.gigaChatConfigured||!(c.retryJob.route==='giga-speechkit'?voices.speechkitConfigured:voices.gigaamConfigured)))continue
    if(!inWindow(campaign.config,new Date()))continue
    if(!((await status()).registered))break
    await startCall(c.campaignId,c.id+'-'+c.scheduled,'due',c.authorizedVersion)
    break
  }
 }catch(e){if(!(e instanceof Problem))console.error('Ошибка очереди')}finally{scanning=false}
}

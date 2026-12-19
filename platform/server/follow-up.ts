import type {Call,CallRoute,Campaign,Config,Contact,Fact,Result} from '../shared.ts'
import {isCampaignVoice,recognitionConflicts} from '../shared.ts'
import {gigaRetry,inWindow,Problem} from './domain.ts'
import {withConversationDecline} from './analysis.ts'
import {callbackRequest} from './callback.ts'

// Scheduling is independent of commercial completeness. Missing information
// about a price must not delete an unambiguous callback request.
export function withCallback(cfg:Config,call:Call,result:Result):Result{
 if(call.status!=='answered'||result.refusal!=='active')return result
 result=withConversationDecline(call,result)
 if(result.conversationDeclined)return result
 const request=callbackRequest(cfg,{...call,result})
 if(request.kind==='none'&&!result.callbackAt&&!result.evidence?.callback)return result
 const evidence={...result.evidence}
 if(request.kind==='timed'){
   evidence.callback=request.proof
   return {...result,evidence,callbackAt:request.at}
 }
 delete evidence.callback
 return {...result,evidence,callbackAt:null,action:'manager_review',reason:request.kind==='none'?'Время перезвона не найдено в словах собеседника.':request.reason}
}

export function callRoute(call:Call):CallRoute{
 if(call.giga)return call.gigaSpeechkit?'giga-speechkit':'giga'
 if(call.yandexOnly)return 'yandex'
 return call.metrics.speechkitReadyMs!=null||String(call.metrics.inputTranscription).includes('SpeechKit')?'speechkit':'realtime'
}

// Keep the order supplied by PostgreSQL. The visitor returns "stop" on
// a reservation or when the single SIP line is no longer available.
export async function scanQueue(contacts:readonly Contact[],
 visit:(person:Contact)=>Promise<'skip'|'stop'>){
 for(const contact of contacts){
  try{
   if(await visit(contact)==='stop')return
  }catch(error){
   // A previous row can become invalid between the scan and the locked
   // recheck. Never try another job after an uncertain database failure.
   if(!(error instanceof Problem)||![404,409].includes(error.statusCode))throw error
  }
 }
}

export function clearPlan(person:Contact){
 person.paused=true
 person.scheduled=null
 person.nextAction='manager_review'
 delete person.callbackJob
 delete person.retryJob
 delete person.authorizedVersion
}

// Classify the requested time without changing it. A later correction to
// the morning supersedes an earlier word "вечером" in a related quote.
export function eveningRequest(cfg:Config,proof:Fact):boolean{
 const wording=[...(proof.related??[]).map(p=>p.quote),proof.quote??''].join(' ')
 const evening=/(?<!\p{L})вечер(?:а|ом)?(?!\p{L})/iu.test(wording)
 if(typeof proof.value!=='string'||!Number.isFinite(Date.parse(proof.value)))return evening
 const at=Temporal.Instant.from(proof.value).toZonedDateTimeISO(cfg.phone.timezone)
 const clock=at.toPlainTime().toString({smallestUnit:'minute'})
 return clock>=cfg.phone.evening||evening&&at.hour>=12
}

// A retry can only redeem the consent of the immediately preceding
// unanswered attempt, with its exact route, voice and unedited schedule.
export function dueGigaRetry(campaign:Campaign,person:Contact,source:Call,clock=Date.now()){
 const job=person.retryJob
 if(!job||campaign.paused||campaign.version!==source.version||campaign.id!==source.campaignId||
    person.callbackJob||person.nextAction!=='retry'||person.status!==source.status||
    person.scheduled!==job.scheduled||Date.parse(job.scheduled)>clock)return false
 const expected=gigaRetry(campaign.config,person,source)
 return !!expected&&expected.callId===job.callId&&expected.voice===job.voice&&expected.route===job.route&&
   expected.scheduled===job.scheduled&&inWindow(campaign.config,new Date(clock))
}

// A human edit wins over a later replay of that same call, including an
// explicit cancellation. Historical calls cannot modify the current queue.
export function planCallback(cfg:Config,person:Contact,call:Call,authorized=false,clock=Date.now()){
 if(person.lastCallId!==call.id||person.id!==call.contactId||call.status!=='answered'||!call.result)return
 if(call.result.refusal!=='active'||person.result&&person.result.refusal!=='active'){
   clearPlan(person)
   return
 }
 if(person.planOverride===call.id||person.planOverride&&person.scheduled&&!person.callbackJob){
   // A correction must not resurrect or fire a manually edited appointment.
   person.paused=true
   delete person.authorizedVersion
   if(person.callbackJob)person.callbackJob.hold='Данные изменились. Проверьте время и повторно разрешите звонок.'
   return
 }
 if(call.result.conversationDeclined||person.result?.conversationDeclined){
   clearPlan(person)
   return
 }
 const request=callbackRequest(cfg,call)
 if(request.kind!=='timed'){
   if(request.kind==='cancel'||request.kind==='unclear'||person.callbackJob?.callId===call.id)clearPlan(person)
   return
 }
 const route=callRoute(call)
 const requestedAt=request.at
 const voice=isCampaignVoice(call.profile)?call.profile:undefined
 const spans=call.metrics.transcriptSpans
 const citations=[request.proof,...(request.proof.related??[])]
 const conflict=recognitionConflicts(call).some(c=>citations.some(quote=>quote.ms===c.ms))
 const interrupted=citations.some(({ms})=>{
   if(ms==null)return true
   if(call.transcript.some(l=>l.speaker==='user'&&l.ms===ms&&l.source==='reviewed'))return false
   const end=Array.isArray(spans)?spans.find(s=>s.speaker==='user'&&s.ms===ms)?.endMs:undefined
   // A separately rejected suffix can change a clock (e.g. the daypart).
   // Hold the job for listening even when the digit span itself is intact.
   return call.metrics.transcriptTailMs===ms||
     call.transcriptState?.gaps.some(g=>!g.reviewed&&g.speaker==='user'&&ms<g.endMs&&(
       g.ms<(end??ms+1)||end!=null&&g.ms-end<=400&&
       (g.reason==='speaker_uncertain'||g.reason==='speaker_background')&&!g.acoustic))
 })
 const permitted=authorized&&!!voice&&person.phone==='sip:labuser'&&
   (route==='realtime'||(route==='giga'||route==='giga-speechkit')&&call.callbackOptIn&&!call.callbackFrom)
 const hold=[
   ...(!call.transcriptState?.complete||call.transcriptState.gaps.some(g=>!g.reviewed)?['Расшифровка неполная. Проверьте запись перед перезвоном']:[]),
   ...(!request.withinWindow?['Вне рабочего окна']:[]),
   ...(clock>=Date.parse(requestedAt)+60_000?['Время прошло']:[]),
   ...(person.attempts>=cfg.phone.attempts?['Лимит попыток исчерпан']:[]),
   ...(interrupted||conflict||!call.recording||call.metrics.sessionInterrupted?['Нужно сверить просьбу по записи']:[]),
 ].join(' · ')||(!permitted?'Автонабор не разрешён':undefined)
 delete person.retryJob
 person.callbackJob={callId:call.id,requestedAt,route,voice,reason:request.reason,...(hold?{hold}:{})}
 person.scheduled=requestedAt
 person.nextAction=call.result.action==='callback_evening'||call.result.stageId==='evening'||
   eveningRequest(cfg,request.proof)?'callback_evening':'schedule_date'
 person.paused=!!hold
 if(hold)delete person.authorizedVersion
 else person.authorizedVersion=call.version
}

// Only the requested minute is eligible. A SIP outage or a restart must
// never produce a late call on a different day.
export function dueAppointment(cfg:Config,p:Contact,version:number,clock=Date.now()){
 const job=p.callbackJob
 if(!job||p.paused||!p.scheduled||job.hold||job.callId!==p.lastCallId||!job.voice||
    p.authorizedVersion!==version||p.phone!=='sip:labuser'||p.attempts>=cfg.phone.attempts||
    p.result?.refusal!=='active'||p.result.conversationDeclined||!['realtime','giga','giga-speechkit'].includes(job.route))return false
 const due=Date.parse(p.scheduled)
 return due<=clock&&clock<due+60_000&&inWindow(cfg,new Date(due))&&inWindow(cfg,new Date(clock))
}

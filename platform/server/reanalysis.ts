import { isDeepStrictEqual } from 'node:util'
import { assessOffer } from './offer-acceptance.ts'
import type {PoolClient} from 'pg'
import type {AnalysisReceipt,Call,Config,Contact,Result} from '../shared.ts'
import {clearPlan,planCallback,withCallback} from './follow-up.ts'
import {verifyResult} from './analysis.ts'
import {reviewedStage} from './contact-stage.ts'
export {setPausedPlan} from './contact-stage.ts'
import {ensure,now} from './domain.ts'
import {blockedNumber,one,pauseNumber,put,write} from './store.ts'

// Correcting a quote or a commercial fact is not a request to resume calls.
// Retain the original evidence when the edited text no longer proves a ban.
// An explicit do-not-call always takes precedence over a wrong recipient.
export function preserveRefusal(before:Result|null,next:Result):Result{
  if(!before||before.refusal==='active'||next.refusal===before.refusal||next.refusal==='refused_do_not_call')return next
  const evidence={...next.evidence,refusal:before.evidence?.refusal}
  delete evidence.callback
  delete evidence.declined
  const kept:Result={...next,evidence,refusal:before.refusal,action:'manager_review',callbackAt:null,
    reason:'Прежний отказ сохранён. Проверьте исправление вручную.'}
  delete kept.conversationDeclined
  if(before.refusal==='refused_non_target'){
    kept.stageId=before.stageId
    evidence.stage=before.evidence?.stage
  }
  return kept
}

// A replay may discover a refusal and return no commercial facts at all.
// Revalidate the old proposal against this call only. Never merge lines
// across two different sets of lots or restore the old callback.
export function keepReviewedFacts(cfg:Config,call:Call,next:Result):Result{
  if(!call.result||next.refusal==='refused_non_target'||next.refusal==='active'&&!next.conversationDeclined||
     next.items.length)return next
  const verified=verifyResult(cfg,call,call.result)
  const fields={...next.fields}
  for(const [id,fact] of Object.entries(verified.fields)){
    if(fields[id]?.value==null&&fact.value!=null)fields[id]=fact
  }
  const evidence={...next.evidence}
  if(!next.stageId&&verified.evidence?.stage)evidence.stage=verified.evidence.stage
  return {...next,fields,items:verified.items,stageId:next.stageId??verified.stageId,evidence}
}

// Replaying a historical call cannot release the current contact. A
// completed offer may retire its own stale review task, never an appointment.
export function finishAcceptedReview(person: Contact, call: Call) {
  const result = call.result
  if (!result?.acceptance?.card || result.action !== 'complete' || result.refusal !== 'active' ||
      result.callbackAt || result.conversationDeclined || call.edited || !call.ended ||
      person.lastCallId !== call.id || person.id !== call.contactId || person.nextAction !== 'manager_review' ||
      person.scheduled || person.callbackJob || person.retryJob || person.planOverride === call.id ||
      person.stageOverride?.callId === call.id || !isDeepStrictEqual(person.result, result)) return
  person.nextAction = 'complete'
  person.paused = true
  delete person.authorizedVersion
}

// All callers hold the write lock. A historical edit cannot replace the
// current conversation, but a permanent ban applies across all campaigns.
export async function syncReviewedContact(cfg:Config,person:Contact,call:Call,q:PoolClient){
  if(!call.result)return
  if(person.lastCallId===call.id){
    person.result=preserveRefusal(person.result,call.result)
    reviewedStage(person,call)
    if(person.result.refusal!=='active'||await blockedNumber(person.phone,q))clearPlan(person)
    else {
      planCallback(cfg,person,call)
      finishAcceptedReview(person,call)
    }
    await put('contacts',person,q)
  }
  if(call.result.refusal!=='active')await pauseNumber(call.phone,q)
}

// Only server-verified results reach this point. No endpoint accepts raw
// model replies or client-side decisions. Recheck ownership under lock.
export async function saveReanalysis(cfg:Config,c:Call,before:string,attempt:Result,receipt:AnalysisReceipt){
  const {id}=c
  ensure(c.ended&&c.contactId&&c.result?.action==='manager_review'&&!c.edited&&
    c.result.refusal==='active'&&receipt.status==='completed','Карточка недоступна для обновления',409)
  const result=keepReviewedFacts(cfg,c,assessOffer(cfg,c,withCallback(cfg,c,attempt),receipt))
  const hadFacts=c.result.stageId||c.result.items.length||c.result.callbackAt||Object.values(c.result.fields).some(f=>f.value!==null)
  ensure(!hadFacts||result.refusal!=='active'||result.conversationDeclined||result.stageId||result.items.length||result.callbackAt||
    Object.values(result.fields).some(f=>f.value!==null),'Новых подтверждённых фактов нет. Прежняя карточка сохранена.',422)
  return await write(async q=>{
   const live=await one('calls',id,q)
   const person=await one('contacts',c.contactId!,q)
   ensure(person.lastCallId===id&&live.result?.refusal==='active'&&person.result?.refusal==='active'&&
    live.result.action==='manager_review'&&live.version===c.version&&live.contactId===c.contactId&&
    !live.edited&&live.analysisAt===c.analysisAt&&JSON.stringify(live.transcriptState)===before&&
    JSON.stringify(live.transcript)===JSON.stringify(c.transcript),'Во время разбора данные изменились',409)
   await q.query('insert into revisions(call_id,doc) values($1,$2)',[id,{result:live.result,analysis:live.analysis,analysisAt:live.analysisAt,transcriptState:live.transcriptState}])
   live.result=result;live.analysisAt=now();live.analysis=receipt;live.transcriptState=c.transcriptState
   if(person.planOverride!==id){
     person.nextAction='manager_review'
     person.paused=true;delete person.authorizedVersion
     person.scheduled=null
   }
   await put('calls',live,q)
   await syncReviewedContact(cfg,person,live,q)
   return {ok:true}
  })
}

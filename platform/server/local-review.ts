import {eveningRequest,withCallback} from './follow-up.ts'
import {keepReviewedFacts,syncReviewedContact} from './reanalysis.ts'
import {isDeepStrictEqual} from 'node:util'
import {existsSync} from 'node:fs'
import type {AnalysisReceipt,Call,Config,Result} from '../shared.ts'
import {ensure,now} from './domain.ts'
import {localOfferDraft} from './offer-draft.ts'
import {decide,localYandexReview,recipientRefusal} from './analysis.ts'
import {callerTimeline,checkedResult,recover} from './transcript.ts'
import {relisten} from './relisten.ts'
import {compareReadings,tradeNumbers} from './analysis-language.ts'
import {one,put,snapshot,write} from './store.ts'

const model='local-evidence-v1'
export function localReview(config:Config,call:Call):{result:Result,analysis:AnalysisReceipt}{
 const stop=recipientRefusal(config,call)
 // A valid seller can withdraw consent after quoting an offer. Extract
 // its supported terms while the verifier preserves the do-not-call.
 if(stop?.refusal==='refused_non_target')return {result:stop,analysis:{model,status:'completed',mentions:[]}}
 const {result:draft,mentions}=localOfferDraft(config,call,{resolveCallback:true})
 const analysis:AnalysisReceipt={model,status:'completed',mentions}
 let result=withCallback(config,call,draft)
 if(result.refusal==='active'&&!result.conversationDeclined){
   // A correction or a split turn may establish a time that no single
   // sentence established. Re-evaluate the configured rules with that
   // evidence, without dismissing a commercial issue on a real lot.
   const proof=result.evidence?.callback
   if(proof&&result.callbackAt&&proof.value===result.callbackAt&&draft.action!=='manager_review'){
     result=decide(config,result,eveningRequest(config,proof))
   }
   const notes:string[]=[]
   if(!result.items.length&&result.stageId==='offer')notes.push('Нет однозначной привязки товара. Проверьте реплики собеседника.')
   const unresolved=mentions.find(m=>m.reason&&m.status==='unclear'&&(m.field==='price'||m.field==='delivered_price'))
   if(unresolved?.reason)notes.push(unresolved.reason)
   else if(result.items.some(it=>!it.fields.price?.value&&!it.fields.delivered_price?.value&&!it.fields.buyer_quote_request?.value))
     notes.push('Не по каждой партии понятна цена.')
   if(!result.reason?.includes('НДС')&&result.items.some(it=>it.fields.price?.value&&it.fields.vat?.value==null))
     notes.push('Уточните НДС по партиям.')
   if(mentions.some(m=>m.field==='wheat_class'&&m.status==='unclear'&&m.itemId&&
     !result.items.find(it=>it.itemId===m.itemId)?.fields.wheat_class?.value))notes.push('Уточните класс пшеницы по документам.')
   const missing=config.fields.filter(f=>f.scope==='item'&&f.required&&result.items.some(it=>it.fields[f.id]?.value==null))
   if(missing.length)notes.push('Нужно уточнить '+missing.map(f=>f.label.toLowerCase()).join(', ')+'.')
   if(notes.length){
     if(result.action==='manager_review'&&result.reason)notes.unshift(result.reason)
     result={...result,action:'manager_review',reason:[...new Set(notes)].join(' ')}
   }
 }
 return {analysis,result:checkedResult({...call,analysis},result)}
}

export function reviewAfterCall(config:Config,call:Call){
 try{return localReview(config,call)}
 catch{
   const result=localYandexReview(config,call)
   if(result.refusal==='active'&&!result.conversationDeclined)result.reason='Локальный разбор не завершился. Проверьте запись и повторите разбор.'
   return {result:checkedResult(call,result),analysis:{model,status:'failed',mentions:[]} satisfies AnalysisReceipt}
 }
}

// Select separate source intervals, never send a proposed reading to the
// decoder. Prioritise a disagreement, a correction and a short answer
// over a long, already corroborated exchange.
export function reviewWindows(call:Call,receipt:AnalysisReceipt){
 const disputed=new Set(compareReadings(call).map(d=>d.ms))
 const spans=callerTimeline(call).flatMap(({ms,endMs})=>{
   const line=call.transcript.find(l=>l.ms===ms&&l.speaker==='user'&&!l.source)
   if(!line||endMs-ms>12000||call.transcriptState?.gaps.some(g=>g.speaker==='user'&&g.reviewed&&
     g.ms<=ms&&g.endMs>=endMs))return []
   const mentions=receipt.mentions.filter(m=>m.ms===ms&&m.source==='stream'&&
     /^(?:price|delivered_price|volume|protein|moisture|gluten|wheat_class|quality|vat|delivered_vat|pickup_point)$/u.test(m.field))
   const score=disputed.has(ms)?6:
     mentions.some(m=>m.status!=='replaced'&&m.status==='unclear')?5:
     mentions.some(m=>m.field==='vat'&&!tradeNumbers(line.text).length)?4:
     mentions.some(m=>m.status==='stated')?3:mentions.length?2:0
   return score?[{ms,endMs,score}]:[]
 })
 return spans.sort((a,b)=>b.score-a.score||b.ms-a.ms).slice(0,8).sort((a,b)=>a.ms-b.ms)
   .map(({ms,endMs})=>({ms,endMs}))
}

// At most one extra local batch. No change of the source transcript, no
// speech recognition API calls, no use of alternate words as new evidence.
export async function reviewRecording(config:Config,call:Call,path:string,signal:AbortSignal){
 const first=reviewAfterCall(config,call)
 const state=call.transcriptState
 if(!state||!call.recording||signal.aborted||first.analysis.status!=='completed'||
    first.result.refusal!=='active'||first.result.conversationDeclined)return first
 const windows=reviewWindows(call,first.analysis)
 if(!windows.length)return first
 try{
   const rows=await relisten(path,windows,signal)
   if(signal.aborted||rows.length!==windows.length||rows.some((r,i)=>r.ms!==windows[i].ms||
     r.endMs!==windows[i].endMs||typeof r.text!=='string'||r.text.length>4000))throw Error('wrong_segments')
   // Keep prior acoustic warnings on repeat processing. Silence in a
   // shorter window must not override a previously detected disagreement.
   const previous=state.focusedPass??[]
   const updated=[...previous,...rows.filter(r=>!previous.some(p=>p.ms===r.ms&&p.text===r.text))]
   const trial={...state,focusedPass:updated,focusedStatus:'processed' as const}
   const checked=reviewAfterCall(config,{...call,transcriptState:trial})
   if(checked.analysis.status!=='completed')throw Error('failed_review')
   Object.assign(state,trial)
   return checked
 }catch{
   state.focusedStatus='failed'
   return first
 }
}

function eligible(c:Call){
 return c.giga&&c.source==='platform'&&c.ended&&c.status==='answered'&&c.contactId&&
   c.recording&&c.transcriptState&&c.transcript.some(l=>l.speaker==='user'&&l.source!=='local')&&
   c.result?.refusal==='active'&&c.result.action==='manager_review'&&!c.edited&&
   (c.analysis?.model===model||!c.analysis&&!c.result.items.length&&!c.result.stageId&&!c.result.callbackAt&&
      !Object.values(c.result.fields).some(f=>f.value!=null))
}

// Reprocessing an archived call must never move its facts into a newer
// contact. Save a full revision, compare the preimage under the write lock,
// and preserve all reviewed lines, appointments and external tool results.
export async function repeatLocalReview(c:Call,expected:string|null,file:string,busy:()=>boolean){
 ensure(eligible(c)&&c.contactId&&c.transcriptState&&existsSync(file),'Для локального разбора нужен сохранённый звонок GigaChat без ручных правок условий.',409)
 ensure(!busy()&&(c.analysisAt??null)===expected,'Обновите журнал и дождитесь завершения звонка.',409)
 const cfg=await snapshot(c.campaignId,c.version)
 const before=structuredClone(c)
 await recover(c,file,new AbortController().signal)
 if(c.transcriptState.secondStatus!=='processed'&&before.transcriptState?.secondStatus==='processed'){
   c.transcriptState=before.transcriptState
   c.metrics=before.metrics
 }
 const next=await reviewRecording(cfg,c,file,new AbortController().signal)
 ensure(next.analysis.status==='completed','Локальный разбор не завершился. Прежняя карточка сохранена.',422)
 ensure(next.result.refusal==='active','Обнаружен отказ. Требуется отдельная проверка.',409)
 next.result=keepReviewedFacts(cfg,c,next.result)
 // An unsuccessful recognition pass may not erase an existing proposal.
 ensure(next.result.conversationDeclined||!before.result?.items.length||next.result.items.length,'Нет новых позиций. Прежняя карточка сохранена.',422)
 return write(async q=>{
   const live=await one('calls',c.id,q)
   ensure(!busy()&&isDeepStrictEqual(live,before),'Во время разбора запись изменилась. Обновите журнал.',409)
   const person=await one('contacts',live.contactId!,q)
   const latest=person.lastCallId===live.id
   if(latest)ensure(person.result?.refusal==='active'&&isDeepStrictEqual(person.result,live.result),
     'Карточка контакта изменилась. Обновите журнал.',409)
   await q.query('insert into revisions(call_id,doc) values($1,$2)',[live.id,before])
   live.result=next.result
   live.analysis=next.analysis
   live.analysisAt=now()
   live.transcriptState=c.transcriptState
   live.metrics=c.metrics
   await put('calls',live,q)
   await syncReviewedContact(cfg,person,live,q)
   return {ok:true,latest,items:live.result.items.length,mentions:live.analysis.mentions.length,analysisAt:live.analysisAt}
 })
}

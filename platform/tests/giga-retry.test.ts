import {test} from 'node:test'
import assert from 'node:assert/strict'
import {isCampaignVoice,routeOptions,type Call,type State} from '../shared.ts'
import {agro,campaign,dialRequest,id,inWindow,nextContact,Problem,stageForAttempt} from '../server/domain.ts'
import {clearPlan,dueGigaRetry,eveningRequest,planCallback} from '../server/follow-up.ts'
import {callbackRequest} from '../server/callback.ts'
import {applyContactPlan,effectiveStage,planInput,setPausedPlan} from '../server/contact-stage.ts'

// Protocol checks only. Request IDs are single-use tokens, never calls.
test('GigaChat · согласия на повтор, перезвон и передачу речи не заменяют друг друга',()=>{
 const requestId=id(),version=campaign(agro()).version
 for(const route of ['giga','giga-speechkit'] as const){
   const base={requestId,version,consent:true,automatic:false,...routeOptions(route,requestId)}
   const once=dialRequest(base)
   assert.ok(!once.automatic&&!once.retryConsent&&!once.callbackConsent)
   const auto={...base,automatic:true,retryConsent:requestId}
   assert.equal(dialRequest(auto).retryConsent,requestId)
   assert.equal(dialRequest({...auto,callbackConsent:requestId}).callbackConsent,requestId)
   for(const change of [{automatic:false},{retryConsent:undefined},{retryConsent:id()},
     {retryConsent:undefined,callbackConsent:requestId},{callbackConsent:id()},{consent:false},
     {requestId:id()},{gigaConsent:undefined},{gigaVoice:undefined},{giga:false}])
     assert.throws(()=>dialRequest({...auto,...change}),Problem)
   if(route==='giga-speechkit')assert.throws(()=>dialRequest({...auto,speechkitConsent:undefined}),Problem)
 }
 for(const route of ['speechkit','yandex','realtime'] as const)
   assert.throws(()=>dialRequest({requestId,version,automatic:true,retryConsent:requestId,consent:true,
     ...routeOptions(route,requestId)}),Problem)
})

// The archive has no busy/no_answer GigaChat recordings. Exercise PBX
// transitions on detached route metadata only. Never save a contact, dial,
// reuse a transcript as missed speech or report this as a recorded outcome.
if(process.env.GLAS_TEST_LOCAL_OFFERS==='1')test('Очередь · переходы SIP для повторов GigaChat по метаданным реальных попыток',async t=>{
 const res=await fetch('http://127.0.0.1:4343/api/state',{redirect:'error',signal:AbortSignal.timeout(6000)})
 assert.ok(res.ok)
 const state:State=await res.json()
 const before=JSON.stringify(state)
 const archive=state.calls.filter(c=>c.source==='platform'&&c.giga&&c.ended&&c.contactId&&isCampaignVoice(c.profile))
 const routes=new Set<string>()
 for(const base of archive){
   const person=state.contacts.find(c=>c.id===base.contactId)
   const campaign=state.campaigns.find(c=>c.id===base.campaignId)
   assert.ok(person&&campaign&&base.ended&&isCampaignVoice(base.profile))
   const cfg=campaign.config
   const owner={...person,lastCallId:base.id,authorizedVersion:base.version,paused:false,
     planOverride:undefined,callbackJob:undefined,retryJob:undefined,scheduled:null}
   // The SIP adapter returns no speech, recording, or result before pickup.
   const source:Call={...base,transcript:[],transcriptState:undefined,analysis:undefined,
     recording:false,metrics:{},result:null,error:undefined,retryOptIn:true}
   const selected={...campaign,version:base.version,paused:false}
   const route=base.gigaSpeechkit?'giga-speechkit':'giga'
   routes.add(route)
   for(const status of ['busy','no_answer'] as const){
     const event={...source,status}
     const next=nextContact(cfg,owner,event)
     const job=next.retryJob
     assert.ok(job&&next.scheduled)
     const due=Date.parse(next.scheduled)
     assert.equal(job.voice,base.profile)
     assert.equal(job.route,route)
     assert.equal(job.callId,base.id)
     assert.equal(next.nextAction,'retry')
     assert.equal(next.result,person.result)
     assert.ok(!next.paused&&next.authorizedVersion===base.version)
     assert.ok(inWindow(cfg,new Date(due))&&due>=Date.parse(base.ended)+cfg.phone.interval*60_000)
     assert.equal(dueGigaRetry(selected,next,event,due-1),false)
     assert.equal(dueGigaRetry(selected,next,event,due),true)
     assert.equal(dueGigaRetry({...selected,paused:true},next,event,due),false)
     assert.equal(dueGigaRetry({...selected,version:0},next,event,due),false)
     for(const change of [{paused:true},{planOverride:base.id},{scheduled:base.ended},
       {authorizedVersion:undefined},{lastCallId:null},{attempts:cfg.phone.attempts},
       {retryJob:{...job,route:route==='giga'?'giga-speechkit' as const:'giga' as const}},
       {retryJob:{...job,voice:job.voice==='eva'?'omni' as const:'eva' as const}}])
       assert.equal(dueGigaRetry(selected,{...next,...change},event,due),false)
     for(const disarmed of [{...event,retryOptIn:undefined},{...event,callbackFrom:base.id},
       {...event,retryOptIn:false,callbackOptIn:true},{...event,gigaSpeechkit:!event.gigaSpeechkit}]){
       assert.equal(dueGigaRetry(selected,next,disarmed,due),false)
       if(disarmed.gigaSpeechkit===event.gigaSpeechkit)
         assert.equal(nextContact(cfg,owner,disarmed).scheduled,null)
     }
     assert.equal(nextContact(cfg,{...owner,attempts:cfg.phone.attempts},event).scheduled,null)
     const manual=structuredClone(next)
     assert.equal(setPausedPlan(manual,next.scheduled,false),undefined)
     assert.ok(!manual.retryJob&&manual.paused&&!manual.authorizedVersion)
     assert.equal(dueGigaRetry(selected,manual,event,due),false)
     clearPlan(next)
     assert.ok(!next.retryJob&&!next.scheduled&&next.paused&&!next.authorizedVersion)
   }
   for(const status of ['rejected','failed','answered'] as const){
     const next=nextContact(cfg,owner,{...source,status})
     assert.ok(!next.retryJob&&!next.scheduled&&next.paused)
   }
 }
 assert.ok(routes.has('giga-speechkit')&&routes.has('giga'))
 await t.test('Ручной этап переживает технические исходы вплоть до следующего разговора',()=>{
   const first=archive.find(c=>c.result?.stageId==='offer'&&c.result.callbackAt)
   const owner=state.contacts.find(c=>c.id===first?.contactId)
   const campaign=state.campaigns.find(c=>c.id===first?.campaignId)
   const missed=state.calls.find(c=>c.contactId===first?.contactId&&c.status==='failed')
   const spoken=archive.find(c=>c.id!==first?.id&&c.contactId===first?.contactId&&
     c.result&&c.transcript.some(l=>l.speaker==='user'&&!l.source))
   assert.ok(first?.ended&&first.result?.callbackAt&&campaign&&owner&&missed&&spoken)
   const person={...owner,status:first.status,lastCallId:first.id,result:first.result,stageOverride:undefined,stageUpdatedAt:undefined,
     planOverride:undefined,callbackJob:undefined,retryJob:undefined,scheduled:null}
   applyContactPlan(person,planInput.parse({callId:first.id,previous:person.scheduled,
     previousStageId:effectiveStage(person),previousStageAt:null,stageId:'evening',scheduled:first.result.callbackAt,
     version:campaign.version}),campaign,first,false,Date.parse(first.ended))
   assert.equal(effectiveStage(person),'evening')
   const pending={...person,lastCallId:missed.id,stageOverride:stageForAttempt(person,missed.id)}
   for(const status of ['busy','no_answer','rejected','failed'] as const){
     const unresolved=nextContact(campaign.config,pending,{...missed,status})
     assert.equal(effectiveStage(unresolved),'evening')
     assert.equal(unresolved.stageOverride?.callId,missed.id)
     assert.equal(unresolved.result,first.result)
     const after=nextContact(campaign.config,unresolved,spoken)
     assert.ok(!after.stageOverride&&!after.stageUpdatedAt)
     assert.equal(after.result,spoken.result)
   }
 })
 await t.test('Архив · вечернее время не изменяет срок и не даёт разрешения на обзвон',()=>{
   let count=0
   for(const call of archive.filter(c=>c.result?.callbackAt)){
     const person=state.contacts.find(c=>c.id===call.contactId)
     const cfg=state.campaigns.find(c=>c.id===call.campaignId)?.config
     assert.ok(person&&cfg&&call.ended)
     const request=callbackRequest(cfg,call)
     if(request.kind!=='timed')continue
     const time=Temporal.Instant.from(request.at).toZonedDateTimeISO(cfg.phone.timezone)
     if(time.toPlainTime().toString({smallestUnit:'minute'})<cfg.phone.evening)continue
     assert.ok(eveningRequest(cfg,request.proof))
     const planned=nextContact(cfg,person,call)
     planCallback(cfg,planned,call,false,Date.parse(call.ended))
     assert.equal(planned.scheduled,request.at)
     assert.equal(planned.nextAction,'callback_evening')
     assert.ok(planned.paused&&!planned.authorizedVersion&&!planned.retryJob)
     count++
   }
   assert.ok(count>0)
 })
 assert.ok(before===JSON.stringify(state))
})

import {test} from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {recipientRefusal} from '../server/analysis.ts'
import {callbackRequest} from '../server/callback.ts'
import {applyContactPlan,effectiveStage,planInput,reviewedStage} from '../server/contact-stage.ts'
import {dueAppointment} from '../server/follow-up.ts'
import {cardsFor,needsReview,nextStep} from '../src/activity.ts'
import type {Call,Contact,State} from '../shared.ts'

// Detached snapshots only. Use the actual request time relative to the
// recorded hangup. No clock, number or seller statement is invented.
if(process.env.GLAS_TEST_LOCAL_OFFERS==='1')test('Этап контакта и ручной план · архив',async t=>{
  const res=await fetch('http://127.0.0.1:4343/api/state',{redirect:'error',signal:AbortSignal.timeout(6000)})
  assert.ok(res.ok)
  const data:State=await res.json()
  const saved=JSON.stringify(data)
  const call=data.calls.find(c=>c.ended&&c.result?.stageId==='offer'&&c.result.items.length&&
    c.transcript.some(l=>l.speaker==='user'&&/в 21:04/iu.test(l.text)))
  const campaign=data.campaigns.find(c=>c.id===call?.campaignId)
  assert.ok(call?.ended&&campaign)
  const request=callbackRequest(campaign.config,call)
  const clock=Date.parse(call.ended)
  assert.ok(request.kind==='timed'&&Date.parse(request.at)>clock)
  const scheduled=request.at
  const other=data.calls.find(c=>c.contactId===call.contactId&&c.version!==campaign.version&&c.status==='failed')
  const wrong=data.calls.find(c=>c.contactId===call.contactId&&c.ended&&c.result?.refusal==='active'&&
    recipientRefusal(c.schema??campaign.config,c)?.refusal==='refused_non_target')
  assert.ok(other&&wrong)

  function at(source:Call):Contact{
    const contact=data.contacts.find(c=>c.id===source.contactId)
    assert.ok(contact)
    const row=structuredClone({...contact,lastCallId:source.id,result:source.result,status:source.status})
    delete row.stageOverride
    delete row.stageUpdatedAt
    return row
  }
  const edit=(c:Contact,change:object)=>planInput.parse({
    callId:c.lastCallId,version:campaign.version,previous:c.scheduled,previousStageId:effectiveStage(c),
    previousStageAt:c.stageUpdatedAt??c.stageOverride?.updatedAt??null,...change
  })
  await t.test('Время и этап меняются вместе, оригинальные цитаты и журнал неизменны',()=>{
    const person=at(call)
    const body=edit(person,{stageId:'evening',scheduled})
    applyContactPlan(person,body,campaign,call,false,clock)
    assert.equal(effectiveStage(person),'evening')
    assert.equal(person.scheduled,scheduled)
    assert.equal(person.stageOverride?.callId,call.id)
    assert.deepEqual(person.result,call.result)
    assert.ok(person.paused&&!person.authorizedVersion&&!dueAppointment(campaign.config,person,campaign.version,Date.parse(scheduled)))
    applyContactPlan(person,edit(person,{stageId:'later'}),campaign,call,false,clock)
    assert.equal(effectiveStage(person),'later')
    assert.equal(person.scheduled,scheduled)
    applyContactPlan(person,edit(person,{stageId:'offer',scheduled:null}),campaign,call,false,clock)
    assert.equal(effectiveStage(person),'offer')
    assert.equal(person.scheduled,null)
    const original=structuredClone(person)
    // Same visible column and time as before, but an older revision.
    assert.throws(()=>applyContactPlan(person,body,campaign,call,false,clock),{statusCode:409})
    assert.deepEqual(person,original)
  })
  await t.test('Этап «Есть товар» опирается на назначение поля в версии разговора',()=>{
    const schema=call.schema
    const field=schema?.fields.find(f=>f.id==='culture')
    assert.ok(schema&&field&&call.result)
    const id='field_'+randomUUID().replaceAll('-','')
    // Keep citations and the current board. Exercise both supported roles
    // of the field that identifies a position in the archived schema.
    const items=call.result.items.map(item=>{
      const {culture,...fields}=item.fields
      return {...item,fields:{...fields,[id]:culture}}
    })
    for(const role of ['culture','item_anchor']){
      const fields=schema.fields.map(f=>f===field?{...f,id,role}:
        role==='item_anchor'&&f.scope==='item'?{...f,role:'custom'}:f)
      const source={...call,schema:{...schema,fields},result:{...call.result,items}}
      const person=at(source)
      applyContactPlan(person,edit(person,{stageId:'offer',scheduled:null}),campaign,source,false,clock)
      reviewedStage(person,source,clock)
      assert.equal(person.stageOverride?.id,'offer')
      assert.ok(person.paused&&!person.authorizedVersion)
      const noSeller={...source,transcript:source.transcript.filter(line=>line.speaker!=='user')}
      reviewedStage(person,noSeller,clock)
      assert.equal(effectiveStage(person),null)
      assert.throws(()=>applyContactPlan(person,edit(person,{stageId:'offer'}),campaign,noSeller,false,clock),{statusCode:422})
    }
    // A key named "culture" can be explicitly reassigned as a custom field.
    const custom={...call,schema:{...schema,fields:schema.fields.map(f=>f===field?{...f,role:'custom'}:f)}}
    const person=at(custom)
    assert.throws(()=>applyContactPlan(person,edit(person,{stageId:'offer'}),campaign,custom,false,clock),{statusCode:422})
    applyContactPlan(person,edit(person,{stageId:'offer'}),campaign,{...call,schema:undefined},false,clock)
    assert.equal(person.stageOverride?.id,'offer')
  })
  await t.test('Без этапа с согласованным временем попадает на проверку, сохраняя дату',async()=>{
    const complete=data.calls.find(c=>c.contactId===call.contactId&&c.ended&&c.transcriptState?.complete&&
      c.result?.refusal==='active'&&c.gigaSpeechkit&&callbackRequest(campaign.config,c).kind==='timed')
    assert.ok(complete?.ended)
    const timed=callbackRequest(campaign.config,complete)
    assert.ok(timed.kind==='timed')
    const start=timed.proof.related?.[0]?.ms??timed.proof.ms
    assert.ok(start!=null)
    // Isolate the actual callback exchange. The preceding unpriced lots
    // would otherwise already require a review before the manual edit.
    const {reviewAfterCall}=await import('../server/local-review.ts')
    const segment={...complete,transcript:complete.transcript.filter(l=>l.ms>=start),analysis:undefined,result:null}
    const source={...segment,...reviewAfterCall(campaign.config,segment)}
    assert.equal(source.result.action,'callback_evening')
    assert.equal(source.result.callbackAt,timed.at)
    const person=at(source)
    const card=()=>cardsFor([person],[source])[0]
    const now=Date.parse(complete.ended)
    applyContactPlan(person,edit(person,{scheduled:timed.at}),campaign,source,false,now)
    assert.equal(needsReview(card()),false)
    const step=nextStep(person)
    applyContactPlan(person,edit(person,{stageId:null}),campaign,source,false,now)
    assert.equal(effectiveStage(person),null)
    assert.ok(needsReview(card())&&person.paused)
    assert.equal(person.scheduled,timed.at)
    assert.equal(nextStep(person),step)
    applyContactPlan(person,edit(person,{stageId:source.result.stageId}),campaign,source,false,now)
    assert.equal(needsReview(card()),false)
  })
  await t.test('Опоздавшая форма не заменяет правки, даже если время осталось тем же',()=>{
    const person=at(call)
    const older=edit(person,{scheduled})
    reviewedStage(person,call,clock)
    const original=structuredClone(person)
    for(const body of [older,edit(person,{version:other.version,stageId:null}),
      edit(person,{callId:other.id,stageId:null}),edit(person,{previous:scheduled,stageId:null}),
      edit(person,{previousStageId:null,stageId:'empty'}),edit(person,{stageId:'later',scheduled,authorizeCallback:true})]){
      assert.throws(()=>applyContactPlan(person,body,campaign,call,false,clock),{statusCode:409})
    }
    assert.deepEqual(person,original)
    applyContactPlan(person,edit(person,{stageId:null}),campaign,call,false,clock)
    assert.equal(effectiveStage(person),null)
    assert.equal(person.result?.stageId,'offer')
    assert.equal(effectiveStage({...person,lastCallId:other.id}),'offer')
  })
  await t.test('Без разговора нет позиции или стоп-листа, перенос без времени требует явной проверки',()=>{
    const person=at(other)
    const original=structuredClone(person)
    for(const stageId of ['later','evening','offer','nontarget']){
      const body=edit(person,{stageId,confirmNonTarget:stageId==='nontarget'})
      assert.throws(()=>applyContactPlan(person,body,campaign,other,false,clock),{statusCode:422})
    }
    assert.deepEqual(person,original)
    for(const stageId of ['later','evening']){
      applyContactPlan(person,edit(person,{stageId,reviewWithoutTime:true}),campaign,other,false,clock)
      assert.equal(effectiveStage(person),stageId)
      assert.ok(person.paused&&person.scheduled===null&&person.nextAction==='manager_review')
    }
  })
  await t.test('Нецелевой контакт требует слов собеседника и отдельного подтверждения',()=>{
    const seller=at(call),person=at(wrong)
    const stageId='nontarget'
    assert.throws(()=>applyContactPlan(seller,edit(seller,{stageId,confirmNonTarget:true}),campaign,call,false,clock),{statusCode:422})
    assert.throws(()=>applyContactPlan(person,edit(person,{stageId}),campaign,wrong,false,clock),{statusCode:409})
    const body=edit(person,{stageId,confirmNonTarget:true})
    applyContactPlan(person,body,campaign,wrong,false,clock)
    assert.equal(person.result?.refusal,'refused_non_target')
    assert.ok(person.result?.evidence?.refusal?.quote)
    assert.ok(person.paused&&person.scheduled===null&&!person.authorizedVersion&&!person.callbackJob)
    assert.throws(()=>applyContactPlan(person,edit(person,{stageId:null}),campaign,wrong,false,clock),{statusCode:409})
    assert.throws(()=>applyContactPlan(seller,edit(seller,{scheduled}),campaign,call,true,clock),{statusCode:409})
  })
  assert.ok(JSON.stringify(data)===saved)
})

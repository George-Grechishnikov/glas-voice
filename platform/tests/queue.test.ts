import {test} from 'node:test'
import assert from 'node:assert/strict'
import {isCampaignVoice,routeOptions,type Call,type State} from '../shared.ts'
import {callbackRequest} from '../server/callback.ts'
import {dialRequest,ensure,inWindow,nextContact,Problem} from '../server/domain.ts'
import {clearPlan,dueAppointment,planCallback,scanQueue,withCallback} from '../server/follow-up.ts'
import {applyContactPlan,effectiveStage,planInput} from '../server/contact-stage.ts'

// Only the GET below touches the local app. No DB, dialer, credentials or
// timers. Opt-in flags and manual queue actions are varied on detached copies
// only. Dates, identities, utterances and campaign versions come from CRM.
if(process.env.GLAS_TEST_LOCAL_OFFERS==='1')test('Очередь · точная минута, исправление и отмена по записи',async t=>{
  const res=await fetch('http://127.0.0.1:4343/api/state',{redirect:'error',signal:AbortSignal.timeout(6000)})
  assert.ok(res.ok)
  const state:State=await res.json()
  const clockText=/\d{1,2}:\d{2}/u
  const sample=state.calls.find(c=>c.ended&&c.gigaSpeechkit&&c.result?.refusal==='active'&&c.transcriptState?.complete===false&&
    new Set(c.transcript.filter(l=>l.speaker==='user'&&l.source!=='local')
      .map(l=>l.text.match(/\d{1,2}:\d{2}/u)?.[0]).filter(Boolean)).size>=2)
  assert.ok(sample?.ended&&sample.result&&sample.contactId&&isCampaignVoice(sample.profile))
  const campaign=state.campaigns.find(c=>c.id===sample.campaignId)
  const contact=state.contacts.find(c=>c.id===sample.contactId)
  const other=state.calls.find(c=>c.campaignId===sample.campaignId&&c.version>0&&c.version!==sample.version&&c.contactId===sample.contactId)
  assert.ok(campaign&&contact&&other)
  const cfg=campaign.config
  const complete=state.calls.find(c=>c.ended&&c.gigaSpeechkit&&c.result?.refusal==='active'&&c.transcriptState?.complete&&
    c.campaignId===campaign.id&&c.version===campaign.version&&c.contactId===contact.id&&
    c.transcript.some(l=>l.speaker==='user'&&l.source!=='local'&&clockText.test(l.text)))
  assert.ok(complete?.ended&&isCampaignVoice(complete.profile))
  const original=JSON.stringify([sample,contact,complete])
  // Evaluate the scheduled time as heard before each caller's correction.
  // Each segment retains its own original completeness and gap report.
  const end=complete.transcript.findIndex(l=>l.speaker==='user'&&l.source!=='local'&&clockText.test(l.text))
  const verified={...complete,transcript:complete.transcript.slice(0,end+1)}
  const confirmed=callbackRequest(cfg,verified)
  const verifiedAt=Date.parse(complete.ended)
  assert.ok(confirmed.kind==='timed'&&confirmed.withinWindow&&Date.parse(confirmed.at)>verifiedAt)
  const index=sample.transcript.findIndex(l=>l.speaker==='user'&&l.source!=='local'&&clockText.test(l.text))
  const prefix={...sample,transcript:sample.transcript.slice(0,index+1)}
  const first=callbackRequest(cfg,prefix),last=callbackRequest(cfg,sample)
  assert.ok(first.kind==='timed'&&first.withinWindow&&last.kind==='timed'&&!last.withinWindow)
  assert.ok(first.at!==last.at&&last.proof.related?.some(q=>q.ms===first.proof.ms))
  const due=Date.parse(first.at),afterHangup=Date.parse(sample.ended)
  assert.ok(due>afterHangup&&inWindow(cfg,new Date(due)))
  const body={requestId:complete.id,version:complete.version,automatic:false,consent:true,
    ...routeOptions('giga-speechkit',complete.id,complete.profile)}
  const once=dialRequest(body)
  const optIn=dialRequest({...body,callbackConsent:complete.id})
  assert.ok(!once.callbackConsent&&optIn.callbackConsent)
  assert.throws(()=>dialRequest({...body,callbackConsent:other.id}))

  function replay(source:Call,optedIn:boolean,authorized:boolean,clock=Date.parse(source.ended!)){
    const call:Call={...source,callbackOptIn:optedIn,result:withCallback(cfg,source,source.result!)}
    const person=nextContact(cfg,structuredClone(contact!),call)
    clearPlan(person)
    delete person.planOverride
    planCallback(cfg,person,call,authorized,clock)
    return {call,person}
  }
  await t.test('Конфликт одного задания не блокирует очередь, системная ошибка останавливает обход',async()=>{
    const earlier=replay(prefix,true,true).person
    const current=replay(verified,true,true).person
    const seen:string[]=[]
    await scanQueue([earlier,current,contact],async candidate=>{
      seen.push(candidate.lastCallId!)
      ensure(candidate.lastCallId===current.lastCallId,'Задание очереди изменилось',409)
      return 'stop'
    })
    assert.deepEqual(seen,[sample.id,complete.id])
    for(const error of [new Error(),new Problem('Сервер завершает работу.',503)]){
      let visits=0
      await assert.rejects(scanQueue([earlier,current],async()=>{visits++;throw error}),error)
      assert.equal(visits,1)
    }
  })
  await t.test('Назначение сохраняется даже без права на автоматический набор',()=>{
    for(const [optedIn,authorized] of [[false,false],[false,true],[true,false]]){
      const {person}=replay(verified,optedIn,authorized)
      assert.equal(person.scheduled,confirmed.at)
      assert.equal(person.callbackJob?.requestedAt,confirmed.at)
      assert.ok(person.paused&&person.callbackJob.hold&&!person.authorizedVersion)
      assert.equal(dueAppointment(cfg,person,verified.version,Date.parse(confirmed.at)),false)
    }
  })
  await t.test('Неполная расшифровка сохраняет просьбу на паузе даже при предварительном согласии',()=>{
    const {call,person}=replay(prefix,true,true)
    assert.equal(person.scheduled,first.at)
    assert.equal(person.callbackJob?.requestedAt,first.at)
    assert.match(person.callbackJob?.hold??'',/Расшифровка неполная/u)
    assert.ok(person.paused&&!person.authorizedVersion)
    assert.equal(dueAppointment(cfg,person,call.version,due),false)
  })
  await t.test('Разрешение действует только в выбранную минуту, для той же версии и того же контакта',()=>{
    const {call,person}=replay(verified,!!optIn.callbackConsent,true)
    const due=Date.parse(confirmed.at)
    assert.ok(!person.paused&&person.authorizedVersion===call.version)
    assert.equal(person.callbackJob?.route,'giga-speechkit')
    assert.equal(person.callbackJob?.voice,call.profile)
    assert.equal(person.scheduled,confirmed.at)
    for(const [clock,allowed] of [[due-1,false],[due,true],[due+59_999,true],[due+60_000,false]] as const)
      assert.equal(dueAppointment(cfg,person,call.version,clock),allowed)
    assert.equal(dueAppointment(cfg,person,other.version,due),false)
    assert.equal(dueAppointment(cfg,{...person,lastCallId:other.id},call.version,due),false)
    assert.equal(dueAppointment(cfg,{...person,attempts:cfg.phone.attempts},call.version,due),false)
    assert.ok(replay(verified,true,true,due+60_000).person.paused)
    assert.ok(replay({...verified,callbackFrom:other.id},true,true).person.paused)
    const before=JSON.stringify(person)
    planCallback(cfg,person,call,true,verifiedAt)
    assert.ok(JSON.stringify(person)===before)
  })
  await t.test('В назначенную минуту можно остановить только неизменённое задание',()=>{
    const {call,person}=replay(verified,true,true)
    const when=Date.parse(confirmed.at)
    assert.ok(dueAppointment(cfg,person,call.version,when))
    const body=planInput.parse({callId:call.id,version:campaign.version,previous:person.scheduled,
      previousStageId:effectiveStage(person),previousStageAt:person.stageUpdatedAt??person.stageOverride?.updatedAt??null,
      scheduled:person.scheduled})
    const before=structuredClone(person)
    for (const edit of [{...body,authorizeCallback:true},{...body,scheduled:call.ended},
      {...body,previousStageAt:call.ended},planInput.parse({scheduled:person.scheduled})])
      assert.throws(()=>applyContactPlan(person,edit,campaign,call,false,when))
    assert.deepEqual(person,before)
    applyContactPlan(person,body,campaign,call,false,when)
    assert.ok(person.paused&&person.callbackJob?.hold&&!person.authorizedVersion)
    assert.equal(person.scheduled,confirmed.at)
    assert.equal(dueAppointment(cfg,person,call.version,when),false)
    assert.throws(()=>applyContactPlan(person,body,campaign,call,false,when),{statusCode:409})
  })
  await t.test('Уточнение заменяет прежний срок, сохраняет источник и точное время вне окна',()=>{
    const {person}=replay(prefix,true,true)
    const final={...sample,callbackOptIn:true,result:withCallback(cfg,sample,sample.result!)}
    planCallback(cfg,person,final,true,afterHangup)
    assert.ok(final.result.callbackAt===last.at&&final.result.evidence?.callback?.ms===last.proof.ms)
    assert.equal(person.scheduled,last.at)
    assert.equal(person.callbackJob?.requestedAt,last.at)
    assert.ok(person.paused&&person.callbackJob.hold&&!person.authorizedVersion)
    for(const when of [due,Date.parse(last.at)])assert.equal(dueAppointment(cfg,person,final.version,when),false)
  })
  await t.test('Повторная обработка сохраняет ручную правку и отмену',()=>{
    for(const edit of [null,last.at]){
      const {call,person}=replay(prefix,true,true)
      clearPlan(person)
      person.planOverride=call.id
      person.scheduled=edit
      if(edit)person.nextAction='schedule_date'
      planCallback(cfg,person,call,true,afterHangup)
      assert.ok(person.paused&&!person.callbackJob&&!person.authorizedVersion)
      assert.equal(person.scheduled,edit)
      assert.equal(dueAppointment(cfg,person,call.version,due),false)
    }
  })
  assert.ok(JSON.stringify([sample,contact,complete])===original)
})

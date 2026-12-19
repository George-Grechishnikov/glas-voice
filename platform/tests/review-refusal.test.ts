import {test} from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import type {Call,Config,Line,State} from '../shared.ts'
import {localYandexReview,recipientRefusal,verifyResult} from '../server/analysis.ts'
import {conversationRefusal} from '../server/refusal-language.ts'
import {cardsFor,refusalCards,blockedNumbers} from '../src/activity.ts'
import {dueAppointment,planCallback} from '../server/follow-up.ts'
import {localReview} from '../server/local-review.ts'
import {keepReviewedFacts,preserveRefusal,setPausedPlan} from '../server/reanalysis.ts'

// The supplied dialogue file stays on the operator's computer. Use ordinal
// positions for citations in these written exchanges, never as audio timings.
const script=process.env.GLAS_DIALOGUES
if(script)test('Отказ в конце диалога · оставляем товар и сохраняем запрет при пересмотре',()=>{
  const config:Config=JSON.parse(readFileSync(new URL('../server/procurement.json',import.meta.url),'utf8'))
  const examples=readFileSync(script,'utf8').split(/^(?=\d\d\. )/mu)
  for(const id of [40,44]){
    const example=examples.find(x=>x.startsWith(id+'. '))
    assert.ok(example)
    const transcript:Line[]=Array.from(example.matchAll(/^(Агроцентр|Собеседник): (.+)$/gmu),
      ([,role,text],ms)=>({speaker:role==='Собеседник'?'user':'assistant',text,ms}))
    const review=(lines:Line[])=>localReview(config,{status:'answered',transcript:lines,metrics:{}} as Call).result
    const last=transcript.findLastIndex(l=>l.speaker==='user')
    assert.ok(last>1)
    const quoted=review(transcript.slice(0,last))
    const stopped=review(transcript)
    assert.equal(quoted.refusal,'active')
    assert.ok(quoted.items.length>0)
    assert.deepEqual(stopped.items,quoted.items)
    assert.equal(stopped.refusal,'refused_do_not_call')
    assert.equal(stopped.evidence?.refusal?.quote,transcript[last].text)
    assert.equal(stopped.callbackAt,null)
    const retained=preserveRefusal(stopped,quoted)
    assert.equal(retained.refusal,stopped.refusal)
    assert.deepEqual(retained.evidence?.refusal,stopped.evidence?.refusal)
    assert.equal(retained.action,'manager_review')
    assert.equal(retained.callbackAt,null)
    assert.equal(retained.evidence?.callback,undefined)
    assert.equal(quoted.refusal,'active')
  }
})

// The old archive may still have the former classification. Reproduce the
// two checks in memory without applying a correction or changing the card.
if(process.env.GLAS_TEST_LOCAL_OFFERS==='1')test('Архив · пересмотр расшифровки и поля не снимает постоянный отказ',async()=>{
  const res=await fetch('http://127.0.0.1:4343/api/state',{redirect:'error',signal:AbortSignal.timeout(6000)})
  assert.ok(res.ok)
  const state:State=await res.json()
  const call=state.calls.find(c=>c.ended&&c.transcript.some(l=>l.speaker==='user'&&/нет хозяйства.*цемент/iu.test(l.text)))
  const cfg=state.campaigns.find(c=>c.id===call?.campaignId)?.config
  assert.ok(cfg&&call)
  const original=JSON.stringify(call)
  const stop=recipientRefusal(cfg,call)
  assert.ok(stop?.refusal==='refused_non_target')
  const history=state.calls.map(c=>c.id===call.id?{...c,result:stop}:c)
  const phone=call.phone
  const cards=cardsFor(state.contacts,history)
  assert.ok(blockedNumbers(state.contacts,history).has(phone))
  const bans=refusalCards(cards,history).filter(c=>c.phone===phone)
  assert.equal(bans.length,1)
  assert.equal(bans[0].call?.id,call.id)
  assert.deepEqual(bans[0].result?.evidence?.refusal,stop.evidence?.refusal)
  const source=call.transcript.findIndex(l=>l.speaker==='user'&&l.ms===stop.evidence?.refusal?.ms)
  assert.ok(source>0)
  const prefix={...call,transcript:call.transcript.slice(0,source)}
  let result=stop
  for(let check=0;check<2;check++){
    const recomputed=verifyResult(cfg,prefix,result)
    assert.equal(recomputed.refusal,'active')
    result=preserveRefusal(result,recomputed)
    assert.equal(result.refusal,stop.refusal)
    assert.equal(result.stageId,stop.stageId)
    assert.deepEqual(result.evidence?.refusal,stop.evidence?.refusal)
    assert.equal(result.callbackAt,null)
  }
  assert.ok(JSON.stringify(call)===original)
})

if(process.env.GLAS_TEST_LOCAL_OFFERS==='1')test('Архив · просьба закончить этот разговор не создаёт постоянный запрет',async()=>{
  const res=await fetch('http://127.0.0.1:4343/api/state',{redirect:'error',signal:AbortSignal.timeout(6000)})
  assert.ok(res.ok)
  const state:State=await res.json()
  const call=state.calls.find(c=>c.ended&&c.status==='answered'&&conversationRefusal(c.transcript)&&
    c.schema&&!recipientRefusal(c.schema,c)&&c.result?.items.length)
  const cfg=state.campaigns.find(c=>c.id===call?.campaignId)?.config
  assert.ok(cfg&&call?.ended&&call.result)
  const source=conversationRefusal(call.transcript)
  assert.ok(source)
  const stopped=localReview(cfg,call).result
  assert.ok(stopped.conversationDeclined)
  assert.equal(stopped.refusal,'active')
  assert.equal(stopped.action,'manager_review')
  assert.equal(stopped.callbackAt,null)
  assert.equal(stopped.evidence?.declined?.ms,source.ms)
  assert.equal(stopped.evidence?.declined?.quote,source.text)
  const earlier=localReview(cfg,{...call,transcript:call.transcript.slice(0,call.transcript.indexOf(source))}).result
  assert.equal(preserveRefusal(stopped,earlier),earlier)
  // The local fallback really returns no commercial items. A replay that
  // found a refusal must retain only facts the same transcript still proves.
  const empty=localYandexReview(cfg,call)
  assert.ok(empty.conversationDeclined&&!empty.items.length)
  const result=keepReviewedFacts(cfg,call,empty)
  assert.ok(result.conversationDeclined&&result.items.length)
  assert.equal(result.callbackAt,null)
  assert.deepEqual(result.items,verifyResult(cfg,call,call.result).items)
  // Exercise a manual plan in memory at the time of a later real attempt
  // on this same SIP contact. No new caller request or call is generated.
  const contact=state.contacts.find(c=>c.id===call.contactId)
  const later=state.calls.find(c=>c.contactId===call.contactId&&c.started>call.ended!)
  assert.ok(contact&&later)
  const person={...contact,result,lastCallId:call.id}
  assert.throws(()=>setPausedPlan(person,later.started,true),{statusCode:409})
  assert.equal(setPausedPlan(person,later.started,false),undefined)
  planCallback(cfg,person,{...call,result})
  assert.equal(person.scheduled,later.started)
  assert.ok(person.paused&&!person.authorizedVersion&&!person.callbackJob)
  assert.equal(dueAppointment(cfg,person,call.version,Date.parse(later.started)),false)
})

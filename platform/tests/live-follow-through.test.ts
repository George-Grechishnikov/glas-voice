import {test} from 'node:test'
import assert from 'node:assert/strict'
import {IntroState,QuestionHistory} from '../../sip-lab/voice/intro-state.ts'
import {questionTopic,type Spoken} from '../server/conversation-patterns.ts'
import {supplierSpeech} from '../server/commercial.ts'
import {callbackRequest} from '../server/callback.ts'
import {situationGuide} from '../server/situations.ts'
import type {Call,Config,State} from '../shared.ts'

// Keep every seller turn in order. From the selected point on, feed the
// actual guarded assistant response into the next turn. Consecutive old
// assistant fragments belong to one response and must not leak back in.
function replay(call:Call,cfg:Config,start:number,replace=true){
  assert.ok(start>=0)
  const focus=situationGuide(cfg).focus,history:Spoken[]=[],intro=new IntroState(),questions=new QuestionHistory()
  const rows=[]
  let prior=''
  function heard(text:string){
    history.push({speaker:'assistant',text})
    questions.confirm(text)
    intro.confirm(text)
  }
  for(const [i,l] of call.transcript.entries()){
    if(l.speaker==='assistant'){
      if(!replace||i<start)heard(l.text)
      continue
    }
    history.push(l)
    const q=questions.lastHeard
    const p=focus(l.text,q,prior,history,intro.disclosed,true)
    if(p&&!('localReply' in p))prior=l.text
    if(i<start)continue
    const old:Spoken|undefined=call.transcript[i+1]
    assert.ok(p&&old?.speaker==='assistant')
    const candidate=p.backup?.afterMs===0?p.backup.text:old.text
    const answer='localReply' in p?p.localReply:p.guard?.(supplierSpeech(candidate,l.text,cfg.phone.voice))
    assert.ok(answer)
    const end='endAfterReply' in p&&p.endAfterReply
    rows.push({move:p.move,question:q,answer,backup:p.backup?.text,end,words:l.text})
    if(end)break
    if(replace)heard(answer)
  }
  return rows
}

if(process.env.GLAS_TEST_LOCAL_OFFERS==='1')test('Архив · продолжение беседы после уточнения суммы и времени',async t=>{
  const res=await fetch('http://127.0.0.1:4343/api/state',{redirect:'error',signal:AbortSignal.timeout(6000)})
  assert.ok(res.ok)
  const state:State=await res.json()
  function source(match:RegExp){
    const call=state.calls.find(c=>c.ended&&c.transcript.some(l=>l.speaker==='user'&&match.test(l.text)))
    assert.ok(call)
    const cfg=state.campaigns.find(c=>c.id===call.campaignId)?.config
    assert.ok(cfg)
    return {call,cfg}
  }
  await t.test('НДС после двух уточнений объёма не становится весом',()=>{
    const {call,cfg}=source(/лям 200/iu)
    const rows=replay(call,cfg,call.transcript.findIndex(l=>l.speaker==='user'&&/лям 200/iu.test(l.text)))
    const [first,again,defer,tax,place]=rows
    assert.match(first.answer,/за тонну или за всю партию/iu)
    assert.equal(questionTopic(again.answer),'volume')
    assert.doesNotMatch(defer.answer,/\?|тонн|парти/iu)
    assert.equal(tax.question,again.answer)
    assert.match(tax.words,/ндс.+%/iu)
    assert.equal(questionTopic(tax.answer),'place')
    assert.equal(tax.answer,tax.backup)
    assert.doesNotMatch(tax.answer,/единиц|объ[её]м|тонн|рубл|миллион|ндс|парти/iu)
    assert.equal(place.question,tax.answer)
    assert.equal(questionTopic(place.answer),'volume')
    assert.match(place.answer,/пшениц/iu)
  })
  await t.test('Явный ответ за весь объём ведёт к НДС без пересчёта',()=>{
    const {call,cfg}=source(/лям двести/iu)
    const [price,basis]=replay(call,cfg,call.transcript.findIndex(l=>l.speaker==='user'&&/лям двести/iu.test(l.text)))
    assert.match(price.answer,/за тонну или за всю партию/iu)
    assert.equal(basis.question,price.answer)
    assert.match(basis.words,/за весь объ[её]м/iu)
    assert.equal(basis.move,'askTax')
    assert.equal(questionTopic(basis.answer),'tax')
    assert.doesNotMatch(basis.answer,/тонн|тысяч|рубл|\d/iu)
  })
  await t.test('Вежливый ответ после нерабочего времени не подтверждает перезвон',()=>{
    const {call,cfg}=source(/в 21:04/iu)
    const request=callbackRequest(cfg,call)
    assert.ok(request.kind==='timed'&&!request.withinWindow)
    const first=call.transcript.findIndex(l=>l.speaker==='user'&&/\d+:\d+/u.test(l.text))
    assert.ok(call.transcript.some(l=>l.speaker==='assistant'&&/до связи в \d+:\d+/iu.test(l.text)))
    for(const replace of [false,true]){
      const [,outside,polite]=replay(call,cfg,first,replace)
      assert.equal(outside.move,'time')
      assert.match(outside.answer,/не звоним.+\?/iu)
      assert.match(polite.words,/не за что/iu)
      if(replace)assert.equal(polite.question,outside.answer)
      assert.ok(polite.end&&polite.move==='close')
      assert.doesNotMatch(polite.answer,/звон|набер|свяж|договор|\d|\?/iu)
    }
  })
})

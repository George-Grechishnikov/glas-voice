import {test} from 'node:test'
import assert from 'node:assert/strict'
import {conversationFor,styleAvailable} from '../server/live-conversation.ts'
import {describe} from '../server/conversation-patterns.ts'
import {tradeNumbers} from '../server/analysis-language.ts'
import {supplierSpeech} from '../server/commercial.ts'
import {IntroState,QuestionHistory} from '../../sip-lab/voice/intro-state.ts'
import {singleQuestion} from '../../sip-lab/voice/omni-output.ts'
import type {State} from '../shared.ts'
import {archiveVersions} from './archived-config.ts'

// Use the existing recorded turns as both the user input and the offending
// assistant proposals. No identifying data or utterances live in this file.
const started=process.env.GLAS_TEST_TURN_STARTED
if(started)test('Согласие говорить, вопрос о самовывозе и сомнительная единица веса остаются разными ходами',async()=>{
  const res=await fetch('http://127.0.0.1:4343/api/state',{redirect:'error',signal:AbortSignal.timeout(6000)})
  assert.ok(res.ok)
  const state:State=await res.json(),call=state.calls.find(c=>c.started===started)
  assert.ok(call?.ended&&call.recording)
  const config=await archiveVersions()(call)
  assert.ok(config&&styleAvailable(config))
  const before=JSON.stringify(call),lines=call.transcript.filter(l=>l.source!=='local')
  const planFor=conversationFor(config)
  const heard=new QuestionHistory(),intro=new IntroState(),moves:string[]=[]
  let prior=''
  for(const [i,l] of lines.entries()){
    if(l.speaker==='assistant'){
      intro.confirm(l.text)
      const repair=lines[i-1]?.speaker==='assistant'
      heard.confirm(l.text,repair)
      if(repair)prior=''
      continue
    }
    const prefix=lines.slice(0,i+1)
    const q=heard.lastHeard
    const make=()=>planFor(l.text,q,prior,prefix,intro.disclosed)
    const plan=make()
    assert.ok(plan?.move&&!plan.endAfterReply)
    const ctx=describe(prefix,l.text,q)
    assert.ok(!ctx.trace.has('place')&&!ctx.trace.has('locality'))
    const rejected=lines[i+1]
    assert.equal(rejected.speaker,'assistant')
    const choose=singleQuestion(text=>plan.guard(supplierSpeech(text,l.text)))
    const safe=choose(rejected.text)
    assert.ok(plan.blocked&&safe!==rejected.text)
    assert.equal(safe.match(/\?/gu)?.length,1)
    assert.equal(choose(rejected.text),'')
    const fresh=make()
    assert.ok(fresh?.move)
    assert.equal(fresh.guard(safe),safe)
    assert.equal(fresh.blocked,undefined)
    moves.push(plan.move)
    if(plan.move==='openingReply'){
      assert.equal(plan.target,'offer')
      if(process.env.GLAS_TEST_LIBRARY)assert.ok(plan.styleHint)
      assert.match(safe,/прода/iu)
      assert.doesNotMatch(safe,/забир|объ[её]м|откуда|цен[уыа]/iu)
    }else if(plan.move==='pickupRole'){
      assert.ok(ctx.pickupRole)
      assert.match(safe,/забираем сами/iu)
      assert.match(safe,/прода/iu)
      assert.doesNotMatch(safe,/сколько|откуда|гарантир/iu)
    }else if(plan.move==='checkWeight'){
      const input=tradeNumbers(l.text),readback=tradeNumbers(safe)
      assert.equal(input.length,1)
      assert.equal(input[0].unit,'missing')
      assert.equal(readback.length,1)
      assert.equal(readback[0].unit,'t')
      assert.equal(readback[0].value,input[0].value)
    }
    prior=l.text
  }
  assert.deepEqual(moves,['openingReply','pickupRole','checkWeight'])
  assert.equal(JSON.stringify(call),before)
})

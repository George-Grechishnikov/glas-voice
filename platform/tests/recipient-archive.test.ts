import assert from 'node:assert/strict'
import test from 'node:test'
import {recipientRefusal} from '../server/analysis.ts'
import {classifyRecipient,wrongRecipient} from '../server/recipient.ts'
import type {State,Line} from '../shared.ts'

// Opt in with an archived call that contains a business denial followed by
// a personal denial. Keep identifiers, utterances and timestamps out of Git.
const target=process.env.GLAS_TEST_RECIPIENT_CALL
if(target)test('Архив · ответ о своей роли сохраняет ранее установленный профиль компании',async t=>{
  const res=await fetch('http://127.0.0.1:4343/api/state',{redirect:'error',signal:AbortSignal.timeout(6000)})
  assert.ok(res.ok)
  const state:State=await res.json()
  const selected=state.calls.find(c=>c.id===target)
  assert.ok(selected?.ended&&selected.recording)
  let compared=0
  for(const call of state.calls){
    const config=call.schema??state.campaigns.find(c=>c.id===call.campaignId)?.config
    assert.ok(config)
    const before=JSON.stringify(call)
    const decision=recipientRefusal(config,call)
    if(call===selected){
      const utterances:Line[]=call.transcript.filter(l=>l.speaker==='user'&&l.source!=='local')
      const denial=utterances.find(l=>classifyRecipient(l.text)==='wrong')
      assert.ok(denial)
      const response=utterances.find(l=>l.ms>denial.ms&&classifyRecipient(l.text)==='redirect')
      assert.ok(response)
      // The follow-up alone must not be enough to block a contact.
      assert.ok(!wrongRecipient([response]))
      assert.ok(wrongRecipient(call.transcript)===denial)
      assert.ok(decision)
      assert.equal(decision.refusal,'refused_non_target')
      assert.equal(decision.stageId,'nontarget')
      assert.ok(decision.evidence?.refusal?.quote===denial.text)
      assert.equal(decision.evidence?.refusal?.ms,denial.ms)
      assert.equal(decision.action,'manager_review')
      assert.equal(decision.callbackAt,null)
      assert.equal(decision.items.length,0)
    }else{
      assert.equal(decision?.refusal??'active',call.result?.refusal??'active')
      compared++
    }
    assert.ok(JSON.stringify(call)===before)
  }
  t.diagnostic('Остальные исходы без изменений — '+compared)
})

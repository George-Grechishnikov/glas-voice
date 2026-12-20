import {test} from 'node:test'
import assert from 'node:assert/strict'
import type {State} from '../shared.ts'
import {archiveVersions} from './archived-config.ts'
import {tradeNumbers} from '../server/analysis-language.ts'
import {cropIds} from '../server/conversation-patterns.ts'
import {verifyYandexAnswer} from '../server/yandex-analysis.ts'

// Replay only the evidence retained on the call. No audio, provider request
// or writeback. The original model response is not required or reproduced.
const started=process.env.GLAS_TEST_ASR_STARTED
if(started)test('Яндекс · сомнительные названия остаются для проверки без переноса условий',async()=>{
  const res=await fetch('http://127.0.0.1:4343/api/state',{redirect:'error',signal:AbortSignal.timeout(6000)})
  assert.ok(res.ok)
  const state:State=await res.json()
  const call=state.calls.find(c=>c.started===started)
  assert.ok(call?.result&&call.analysis?.status==='completed')
  const config=await archiveVersions()(call)
  assert.ok(config)
  const before=JSON.stringify(call)
  const {result,analysis}=call
  const lineOf=(ms?:number)=>call.transcript.findIndex(l=>l.speaker==='user'&&l.ms===ms)
  const facts=analysis.mentions.map(({field,ms,quote,status,itemId})=>{
    const lot=result.items.findIndex(i=>i.itemId===itemId)+1
    assert.ok(lot>0&&lineOf(ms)>=0)
    const value=field==='volume'?tradeNumbers(quote).find(n=>n.role==='volume')?.value:result.items[lot-1].fields[field].value
    assert.ok(value!=null)
    return {field,lot,line:lineOf(ms),quote,status,value:String(value)}
  })
  const {result:checked,mentions}=verifyYandexAnswer(config,call,{
    facts,stage:result.stageId??'',stageLine:lineOf(result.evidence?.stage?.ms),
    refusal:result.refusal,refusalLine:lineOf(result.evidence?.refusal?.ms),
    callbackLine:lineOf(result.evidence?.callback?.ms),failedClarifications:[],ambiguous:false
  })
  const names=mentions.filter(m=>m.field==='culture')
  const unclear=names.filter(m=>!cropIds(m.quote).length)
  assert.equal(unclear.length,2)
  assert.ok(unclear.every(m=>m.status==='unclear'&&m.itemId===null))
  assert.equal(checked.action,'manager_review')
  assert.equal(checked.items.length,1)
  const [lot]=checked.items
  assert.ok(names.some(m=>cropIds(m.quote).length&&m.itemId===lot.itemId&&m.quote===lot.fields.culture.value))
  assert.ok(mentions.some(m=>m.field==='volume'&&m.itemId===lot.itemId))
  assert.equal(lot.fields.volume.value,null)
  assert.ok(JSON.stringify(call)===before)
})

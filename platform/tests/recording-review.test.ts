import {test} from 'node:test'
import assert from 'node:assert/strict'
import {existsSync} from 'node:fs'
import {join} from 'node:path'
import type {State} from '../shared.ts'
import {tradeNumbers} from '../server/analysis-language.ts'
import {reviewAfterCall,reviewRecording,reviewWindows} from '../server/local-review.ts'
import {verifiedFact,cropStem} from '../server/analysis.ts'
import {indicators,unassigned} from '../src/position-data.ts'

// All turns, expected amounts and time boundaries come from the same
// actual recording. This replay never writes back to the local service.
if(process.env.GLAS_TEST_LOCAL_OFFERS==='1')test('Архив · две культуры, поправка цены, ответ о НДС и неоднозначный класс',async t=>{
  const res=await fetch('http://127.0.0.1:4343/api/state',{redirect:'error',signal:AbortSignal.timeout(6000)})
  assert.ok(res.ok)
  const state:State=await res.json()
  const source=state.calls.find(c=>c.gigaSpeechkit&&c.ended&&c.transcript.some(l=>
    l.speaker==='user'&&/двадцатк/iu.test(l.text))&&c.transcript.some(l=>
      l.speaker==='user'&&/покупать.+продавать/iu.test(l.text)))
  const campaign=state.campaigns.find(p=>p.id===source?.campaignId)
  assert.ok(source?.schema&&campaign)
  const config={...campaign.config,fields:source.schema.fields,stages:source.schema.stages}
  const call=structuredClone(source)
  delete call.analysis
  call.result=null
  if(call.transcriptState){
    delete call.transcriptState.focusedPass
    delete call.transcriptState.focusedStatus
  }
  const lines=call.transcript.filter(l=>l.speaker==='user'&&!l.source)
  const amounts=(unit:string)=>lines.flatMap(l=>tradeNumbers(l.text)
    .filter(n=>!n.superseded&&(unit==='t'?n.unit==='t':n.currency==='RUB')).map(n=>({ms:l.ms,value:n.value})))
  const [before,wheatPrice,barleyPrice]=amounts('RUB')
  const [wheatWeight,barleyWeight]=amounts('t')
  assert.ok(before&&wheatPrice&&barleyPrice&&wheatWeight&&barleyWeight)
  const yes=lines.find(l=>l.ms>before.ms&&l.ms<wheatPrice.ms&&/^да[.! ]*$/iu.test(l.text))
  assert.ok(yes)
  function check(result:ReturnType<typeof reviewAfterCall>){
    const r=result.result
    assert.equal(result.analysis.status,'completed')
    assert.equal(r.stageId,'offer')
    assert.equal(r.items.length,2)
    assert.equal(r.action,'manager_review')
    assert.equal(r.callbackAt,null)
    const replay={...call,...result}
    for(const [name,price,weight] of [['пшеница',wheatPrice,wheatWeight],['ячмень',barleyPrice,barleyWeight]] as const){
      const it=r.items.find(i=>i.fields.culture.value===name)
      assert.ok(it)
      const fields=it.fields
      for(const [fact,expected] of [[fields.volume,weight],[fields.price,price]] as const){
        assert.ok(fact.value===expected.value&&fact.ms===expected.ms)
        assert.ok(fact.quote&&lines.some(l=>l.ms===fact.ms&&l.text.includes(fact.quote!)))
      }
      assert.equal(fields.vat.value,null)
      assert.equal(fields.wheat_class.value,null)
      const rows=indicators(r,replay,it,config.fields)
      const vat=rows.find(f=>f.id==='vat')
      assert.ok(vat?.kind==='check'&&vat.text==='Уточнить НДС')
      assert.equal(vat.clips.some(c=>c.ms===yes!.ms),name==='пшеница')
      if(name==='пшеница'){
        assert.ok(fields.price.confirmedMs!>price.ms)
        assert.ok(result.analysis.mentions.some(m=>m.field==='vat'&&m.ms===yes!.ms&&m.status==='replaced'))
        assert.ok(result.analysis.mentions.some(m=>m.field==='price'&&m.ms===before.ms&&m.status==='replaced'))
        assert.ok(rows.some(f=>f.id==='wheat_class'&&f.kind==='check'&&f.clips.some(q=>/двадцатк/iu.test(q.text))))
      }
      const def=config.fields.find(f=>f.id==='price')!
      const anchors=r.items.map(i=>cropStem(String(i.fields.culture.value)))
      assert.ok(verifiedFact(config,call,def,fields.price,cropStem(name),anchors))
      assert.equal(verifiedFact(config,call,def,fields.price,cropStem(name==='пшеница'?'ячмень':'пшеница'),anchors),null)
    }
    assert.ok(unassigned(replay,config.fields).some(m=>m.field==='pickup_point'&&/база/iu.test(m.quote)))
  }
  const first=reviewAfterCall(config,call)
  check(first)
  const windows=reviewWindows(call,first.analysis)
  assert.ok(windows.length>0&&windows.length<=8&&windows.every(w=>lines.some(l=>l.ms===w.ms)))
  assert.ok([wheatPrice,barleyPrice,wheatWeight,barleyWeight,yes].every(l=>windows.some(w=>w.ms===l.ms)))
  if(process.env.GLAS_TEST_LOCAL_RELISTEN==='1')await t.test('Изолированная дорожка · автоматическая повторная проверка',async()=>{
    const file=join(import.meta.dirname,'../.runtime/audio',call.id+'.wav')
    assert.ok(existsSync(file))
    const checked=await reviewRecording(config,call,file,new AbortController().signal)
    assert.equal(call.transcriptState?.focusedStatus,'processed')
    const focused=call.transcriptState?.focusedPass
    assert.ok(focused?.length===windows.length)
    assert.ok([wheatPrice,barleyPrice,wheatWeight,barleyWeight].every(x=>focused.some(l=>
      l.ms===x.ms&&tradeNumbers(l.text).some(n=>n.value===x.value))))
    check(checked)
    // At the time of the correction, the buyer has not yet repeated it.
    // An independently decoded, unambiguous change can reuse the earlier
    // unit, but cannot reuse either the previous tax answer or a future yes.
    const prefix=structuredClone(call)
    prefix.transcript=prefix.transcript.filter(l=>l.ms<=wheatPrice.ms)
    if(prefix.transcriptState){
      prefix.transcriptState.focusedPass=focused.filter(l=>l.ms<=wheatPrice.ms)
      prefix.transcriptState.secondPass=prefix.transcriptState.secondPass?.filter(l=>l.ms<=wheatPrice.ms)
    }
    const partial=reviewAfterCall(config,prefix).result.items.find(i=>i.fields.culture.value==='пшеница')!
    assert.ok(partial.fields.price.value===wheatPrice.value&&partial.fields.price.ms===wheatPrice.ms)
    assert.equal(partial.fields.price.confirmedMs,undefined)
    assert.equal(partial.fields.vat.value,null)
    assert.ok(JSON.stringify(source.transcript)===JSON.stringify(call.transcript))
  })
})

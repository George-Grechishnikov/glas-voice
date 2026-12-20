import {test} from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {id,allowCloudAnalysis,dialRequest,Problem} from '../server/domain.ts'
import {routeOptions,type State,type Fact,type Field} from '../shared.ts'
import {verifyYandexAnswer,yandexAnalysisRequest,analyzeYandex} from '../server/yandex-analysis.ts'
import {checkedResult} from '../server/transcript.ts'
import {quoteSource,tradeNumbers} from '../server/analysis-language.ts'
import {indicators,type Indicator} from '../src/position-data.ts'
import {archiveVersions} from './archived-config.ts'

test('Согласие на один разбор привязано к провайдеру и конкретному вызову',()=>{
  const requestId=id()
  const b={requestId,version:1,automatic:false,consent:true}
  const choice=routeOptions('yandex',requestId)
  assert.equal(dialRequest({...b,...choice}).yandexAnalysisConsent,requestId)
  assert.equal(dialRequest({...b,...choice,yandexAnalysisConsent:undefined}).yandexAnalysisConsent,undefined)
  assert.throws(()=>dialRequest({...b,...choice,yandexAnalysisConsent:id()}),Problem)
  for(const mode of ['realtime','speechkit'] as const){
    const c=dialRequest({...b,...routeOptions(mode,requestId)})
    assert.equal(c.yandexAnalysisConsent,undefined)
    assert.throws(()=>dialRequest({...c,yandexAnalysisConsent:requestId}),Problem)
    assert.throws(()=>allowCloudAnalysis(c,'yandex'),Problem)
  }
  assert.throws(()=>allowCloudAnalysis(choice,'openai'),Problem)
  assert.doesNotThrow(()=>allowCloudAnalysis(choice,'yandex'))
})

// Opt-in replay of an actual local multi-item call. No API credentials, test
// offers or transcript files in source control. The original raw completion
// is optional and can be discarded once the import has been checked.
const started=process.env.GLAS_TEST_YANDEX_STARTED
if(started)test('Яндекс · сверка нескольких партий в журнале, карточке и таблице с реальным звонком',async t=>{
  const response=await fetch('http://127.0.0.1:4343/api/state',{redirect:'error',signal:AbortSignal.timeout(6000)})
  assert.ok(response.ok)
  const state:State=await response.json()
  const call=state.calls.find(c=>c.started===started)
  assert.ok(call?.yandexOnly&&call.ended&&call.recording&&call.analysis?.status==='completed'&&call.result)
  const {result,analysis}=call
  // A later manual test on the same handset replaces its current card,
  // while the earlier multi-lot result remains attached to its call.
  const p=state.contacts.find(p=>p.id===call.contactId&&p.campaignId===call.campaignId)
  assert.ok(p?.paused&&!p.scheduled&&!p.authorizedVersion)
  const latest=state.calls.find(c=>c.id===p.lastCallId)
  assert.ok(latest?.contactId===call.contactId&&latest?.ended&&latest.result&&latest.started>=call.started)
  assert.deepEqual(p.result,latest.result)
  const config=await archiveVersions()(call)
  assert.ok(config)
  const before=JSON.stringify(call)
  const {input}=yandexAnalysisRequest(config,call)
  const wire=JSON.parse(input)
  assert.deepEqual(Object.keys(wire),['fields','stages','transcript'])
  assert.ok(!input.includes(call.id)&&!input.includes(call.phone))
  for(const line of wire.transcript){
    assert.deepEqual(Object.keys(line),['line','speaker','text'])
    assert.notEqual(call.transcript[line.line].source,'local')
  }
  const stopped=await analyzeYandex(config,call,AbortSignal.abort())
  assert.equal(stopped.action,'manager_review')
  assert.equal(stopped.items.length,0)
  assert.ok(result.items.length>=2)
  assert.equal(new Set(result.items.map(r=>r.itemId)).size,result.items.length)
  const lines=call.transcript.filter(l=>l.speaker==='user'&&l.source!=='local')
  for(const mention of analysis.mentions){
    assert.ok(quoteSource(lines,mention))
    if(mention.itemId)assert.equal(result.items.filter(r=>r.itemId===mention.itemId).length,1)
  }
  const itemFields:Field[]=config.fields.filter(f=>f.scope==='item')
  for(const item of result.items){
    const values=indicators(result,call,item,config.fields)
    assert.ok(item.fields.culture.value&&quoteSource(lines,item.fields.culture))
    for(const f of itemFields){
      const v:Fact=item.fields[f.id]
      const entry:Indicator|undefined=values.find(e=>e.id===f.id)
      assert.ok(entry&&v)
      if(v.value!==null)assert.ok(quoteSource(lines,v))
      if(v.value!==null&&(f.type==='number'||f.id==='vat'))assert.ok(v.confirmedMs!>v.ms!)
      if(entry.kind==='check'){
        assert.equal(v.value,null)
        assert.ok(analysis.mentions.some(m=>m.field===f.id&&m.itemId===item.itemId&&m.status!=='replaced'))
        for(const clip of entry.clips.filter(c=>!c.label.includes('черновик')))
          assert.ok(analysis.mentions.some(m=>m.ms===clip.ms&&m.itemId===item.itemId&&m.field===f.id&&m.quote===clip.text))
        if(f.id==='price'&&entry.text.includes('₽/т'))assert.ok(entry.clips.some(c=>tradeNumbers(c.text).some(n=>n.unit==='RUB/t')))
      }
    }
  }
  if(!call.transcriptState?.complete)assert.equal(result.action,'manager_review')
  const path=process.env.GLAS_TEST_YANDEX_RESPONSE
  if(path){
    const saved=JSON.parse(readFileSync(path,'utf8'))
    const payload=JSON.parse(saved.content)
    const verified=verifyYandexAnswer(config,call,payload)
    assert.deepEqual(checkedResult(call,verified.result),result)
    assert.deepEqual(verified.mentions,analysis.mentions)
    assert.equal(analysis.tokens,saved.tokens)
    assert.throws(()=>verifyYandexAnswer(config,call,saved.content))
    assert.throws(()=>verifyYandexAnswer(config,call,payload.facts))
  }
  assert.equal(JSON.stringify(call),before)
  t.diagnostic('Партий '+result.items.length+', проверено цитат '+analysis.mentions.length)
})

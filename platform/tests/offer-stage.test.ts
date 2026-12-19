import {test} from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import type {Call,Config,Line,Result,State} from '../shared.ts'
import {localOfferDraft} from '../server/offer-draft.ts'
import {reviewAfterCall} from '../server/local-review.ts'
import {callbackRequest} from '../server/callback.ts'
import {eveningRequest} from '../server/follow-up.ts'

function assertSource(transcript:Line[],result:Result){
  const proof=result.evidence?.stage
  assert.ok(proof?.quote&&proof.ms!=null)
  assert.ok(transcript.some(l=>l.speaker==='user'&&l.source!=='local'&&l.ms===proof.ms&&l.text.includes(proof.quote!)))
}

// These dialogues are explicitly marked as synthetic by their author.
// The ordinal positions locate lines only, with no manufactured recording,
// call start, price, contact record or promise of a callback.
const scripts=process.env.GLAS_DIALOGUES
if(scripts)test('Учебные диалоги Агроцентр · распродано, продажа позже, смешанные партии и отказы',()=>{
  const cfg:Config=JSON.parse(readFileSync(new URL('../server/procurement.json',import.meta.url),'utf8'))
  const blocks=readFileSync(scripts,'utf8').split(/^(?=\d\d\. )/mu).slice(1)
  assert.equal(blocks.length,50)
  const review=(id:number)=>{
    const block=blocks.find(b=>Number(b.slice(0,2))===id)!
    const transcript:Line[]=Array.from(block.matchAll(/^(Агроцентр|Собеседник): (.+)$/gmu),
      ([,role,text],ms)=>({speaker:role==='Собеседник'?'user':'assistant',text,ms}))
    const sample={status:'answered',transcript,metrics:{}} as Call
    const {result}=localOfferDraft(cfg,sample)
    if(result.stageId)assertSource(transcript,result)
    if(result.stageId==='empty')assert.equal(reviewAfterCall(cfg,sample).result.action,'manager_review')
    return result
  }
  for(const id of [31,45]){
    const r=review(id)
    assert.equal(r.stageId,'empty')
    assert.equal(r.action,'complete')
    assert.equal(r.refusal,'active')
    assert.equal(r.items.length,0)
    assert.equal(r.callbackAt,null)
  }
  for(const id of [32,34,35]){
    const r=review(id)
    assert.equal(r.stageId,'later')
    assert.equal(r.refusal,'active')
    assert.equal(r.action,'manager_review')
    assert.equal(r.callbackAt,null)
    assert.equal(r.items.length,0)
  }
  const mixed=review(13)
  assert.equal(mixed.stageId,'offer')
  assert.equal(mixed.items.length,2)
  assert.ok(mixed.items.every(it=>it.fields.culture.value!=null))
  assert.ok(!mixed.items.some(it=>/подсолнеч/iu.test(String(it.fields.culture.value))))
  for(const id of [41,42]){
    const r=review(id)
    assert.equal(r.stageId,'nontarget')
    assert.equal(r.refusal,'refused_non_target')
    assert.equal(r.callbackAt,null)
  }
  for(const id of [40,44]){
    const r=review(id)
    assert.equal(r.stageId,'offer')
    assert.ok(r.items.length)
    assert.equal(r.refusal,'refused_do_not_call')
    assert.equal(r.callbackAt,null)
  }
})

if(process.env.GLAS_TEST_LOCAL_OFFERS==='1')test('Архив · реальное время перезвона независимо от колонок и проверки условий',async t=>{
  const res=await fetch('http://127.0.0.1:4343/api/state',{redirect:'error',signal:AbortSignal.timeout(6000)})
  assert.ok(res.ok)
  const state:State=await res.json()
  let total=0,evening=0,available=0,wrong=0,segments=0
  for(const call of state.calls){
    if(!call.giga||!call.ended||call.status!=='answered'||!call.schema||!call.transcript.length)continue
    const base=state.campaigns.find(p=>p.id===call.campaignId)?.config
    assert.ok(base)
    const cfg={...base,fields:call.schema.fields,stages:call.schema.stages,
      phone:{...base.phone,timezone:call.schema.timezone}}
    const before=JSON.stringify(call)
    const sample={...call,result:null,analysis:undefined}
    const {result,analysis}=reviewAfterCall(cfg,sample)
    assert.equal(analysis.status,'completed')
    if(result.stageId)assertSource(call.transcript,result)
    if(result.refusal==='refused_non_target'){
      wrong++
      assert.equal(result.stageId,'nontarget')
      assert.equal(result.callbackAt,null)
    }
    const request=callbackRequest(cfg,sample)
    if(request.kind==='timed'&&eveningRequest(cfg,request.proof)){
      evening++
      assert.equal(result.callbackAt,request.at)
      assert.deepEqual(result.evidence?.callback,request.proof)
      if(result.items.length){
        available++
        assert.equal(result.stageId,'offer')
      }
      // Re-read just the continuous original callback segment, starting
      // with the first citation. No inserted turns or changed timestamps.
      const start=request.proof.related?.[0]?.ms??request.proof.ms!
      const transcript=call.transcript.filter(l=>l.ms>=start)
      const segment=reviewAfterCall(cfg,{...sample,transcript}).result
      if(!segment.items.length&&segment.callbackAt===request.at){
        segments++
        assert.equal(segment.stageId,'evening')
        assertSource(transcript,segment)
        if(!call.transcriptState?.complete)assert.equal(segment.action,'manager_review')
      }
    }
    total++
    assert.ok(JSON.stringify(call)===before)
  }
  assert.ok(total>0&&wrong>0&&evening>0&&available>0&&segments>0)
  t.diagnostic('Архив GigaChat. Разговоров '+total+', вечерних просьб '+evening+', с товаром и перезвоном '+available+', нецелевых '+wrong)
})

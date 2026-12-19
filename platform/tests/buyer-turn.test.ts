import {test} from 'node:test'
import assert from 'node:assert/strict'
import {QuestionHistory,IntroState} from '../../sip-lab/voice/intro-state.ts'
import {singleQuestion} from '../../sip-lab/voice/omni-output.ts'
import {OmniTurnText} from '../../sip-lab/voice/omni-turn.ts'
import {situationGuide} from '../server/situations.ts'
import {buyerRisk} from '../server/turn-policy.ts'
import {supplierSpeech} from '../server/commercial.ts'
import type {State} from '../shared.ts'

// Each old completion gets its actual audible prefix, even if a previous
// completion would now have been blocked. No generated seller responses.
if(process.env.GLAS_TEST_LOCAL_OFFERS==='1')test('Архив · закупщик не меняет роль и не превращает предложение продавца в сделку',async()=>{
  const res=await fetch('http://127.0.0.1:4343/api/state',{redirect:'error',signal:AbortSignal.timeout(6000)})
  assert.ok(res.ok)
  const state:State=await res.json()
  const call=state.calls.find(c=>c.gigaSpeechkit&&c.transcript.some(l=>l.speaker==='user'&&/двадцатк/iu.test(l.text))&&
    c.transcript.some(l=>l.speaker==='user'&&/покупать.+продавать/iu.test(l.text)))
  const cfg=state.campaigns.find(c=>c.id===call?.campaignId)?.config
  assert.ok(call?.ended&&cfg)
  const lines=call.transcript.filter(l=>l.source!=='local'&&!/^Мм/u.test(l.text))
  const focus=situationGuide(cfg).focus,identity=new IntroState(),questions=new QuestionHistory(),seen=new Set<string>()
  let prior=''
  for(const [i,l] of lines.entries()){
    if(l.speaker==='assistant'){identity.confirm(l.text);questions.confirm(l.text);continue}
    const plan=focus(l.text,questions.lastHeard,prior,lines.slice(0,i+1),identity.disclosed,true)
    if(!plan||'localReply' in plan)continue
    prior=l.text
    const old=lines[i+1]
    if(old?.speaker!=='assistant'||!('blocked' in plan))continue
    const raw=old.text
    const choose=singleQuestion(text=>plan.guard?.(supplierSpeech(text,l.text,cfg.phone.voice))??text)
    const parts:string[]=[]
    const parser=new OmniTurnText(text=>{const safe=choose(text);if(safe)parts.push(safe)})
    for(const delta of raw)parser.text({delta},false)
    parser.text({text:raw},true)
    parser.complete()
    const output=parts.join(' ')
    assert.ok(output.trim()&&output.split('?').length<=2)
    assert.doesNotMatch(output,/(?:2-го|второго) класса|установлен|готовить докумен|по цене договорил|объ[её]м интересу|требован/iu)
    if(/двадцатк/iu.test(l.text)){
      assert.match(output,/показатель/iu)
      assert.equal(plan.blocked,'unsupportedGrade')
      seen.add('grade')
    }else if(/по цене договорил/iu.test(raw)){
      assert.match(output,/за тонну/iu)
      assert.doesNotMatch(output,/сколько тонн/iu)
      seen.add('weight')
    }else if(/А НДС в эту сумму входит/iu.test(raw)){
      assert.equal(output,raw)
      seen.add('natural')
    }else if(/^А откуда забирать/iu.test(raw)){
      assert.equal(plan.blocked,'alreadyKnown')
      assert.doesNotMatch(output,/откуда|место|район/iu)
      seen.add('pickup')
    }else if(/цена.+установлена/iu.test(raw)){
      assert.equal(plan.blocked,'deal')
      assert.equal(plan.move,'askTax')
      assert.match(output,/ндс.+\?/iu)
      assert.match(plan.backup?.text??'',/ндс.+\?/iu)
      assert.doesNotMatch(output,/рубл|\d|сколько|подтверд/iu)
      seen.add('price')
    }else if(/объ[её]м и цена/iu.test(raw)){
      assert.match(output,/ячмен/iu)
      assert.match(output,/тонн/iu)
      assert.doesNotMatch(output,/цен[ау]|ндс/iu)
      seen.add('next')
    }else if(/объ[её]м интересу/iu.test(raw)){
      assert.equal(buyerRisk(raw),'sellerRole')
      assert.match(output,/тонн ячменя/iu)
      assert.doesNotMatch(output,/ндс|рубл/iu)
      seen.add('role')
    }else if(/требования по/iu.test(raw)){
      assert.equal(buyerRisk(raw),'sellerRole')
      assert.equal(plan.move,'buyerCorrection')
      assert.match(output,/покупаем|закупаем/iu)
      assert.match(output,/ндс/iu)
      assert.doesNotMatch(output,/объ[её]м|тонн/iu)
      seen.add('firstCorrection')
    }else if(/покупать.+продавать/iu.test(l.text)){
      assert.equal(plan.move,'buyerCorrection')
      assert.match(output,/анализ/iu)
      assert.doesNotMatch(output,/рубл|пшениц|\d/iu)
      seen.add('secondCorrection')
    }else if(/готовить документы/iu.test(raw)){
      assert.equal(plan.blocked,'deal')
      assert.match(output,/благодарю|спасибо/iu)
      assert.doesNotMatch(output,/\?/u)
      seen.add('documents')
    }
  }
  for(const key of ['grade','weight','natural','pickup','price','next','role','firstCorrection','secondCorrection','documents'])
    assert.ok(seen.has(key),key)
})

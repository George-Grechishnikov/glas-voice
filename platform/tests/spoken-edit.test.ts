import test from 'node:test'
import assert from 'node:assert/strict'
import {spokenEdit} from '../server/spoken-edit.ts'
import {tradeNumbers} from '../server/analysis-language.ts'
import {supplierSpeech} from '../server/commercial.ts'
import {QuestionHistory} from '../../sip-lab/voice/intro-state.ts'
import {OmniTurnText} from '../../sip-lab/voice/omni-turn.ts'
import {singleQuestion} from '../../sip-lab/voice/omni-output.ts'
import type {State} from '../shared.ts'

// Keep the conversation on the machine. Only replay actual streaming text,
// never second-pass suggestions or invented answers.
const recorded=process.env.GLAS_TEST_SPOKEN_STARTED
if(recorded)test('Агроцентр · краткая сверка сохраняет цену, товар, единицу и место вывоза',async t=>{
  const res=await fetch('http://127.0.0.1:4343/api/state',{redirect:'error',signal:AbortSignal.timeout(6000)})
  assert.ok(res.ok)
  const state:State=await res.json()
  const call=state.calls.find(c=>c.started===recorded)
  assert.ok(call?.ended&&call.recording&&call.yandexOnly)
  const questions=new QuestionHistory()
  let latest='',ordinary=0,prices=0
  for(const [index,line] of call.transcript.entries()){
    if(line.source==='local')continue
    if(line.speaker==='user'){latest=line.text;continue}
    const previous=call.transcript[index-1]
    // A hearing repair must not replace the original subject in memory.
    const repair=previous?.speaker==='assistant'&&!!call.transcriptState?.gaps.some(g=>
      g.reason==='empty_transcript'&&g.ms>previous.ms&&g.ms<line.ms)
    if(repair)latest=''
    const prior=questions.lastHeard
    const choose=singleQuestion(raw=>spokenEdit(supplierSpeech(raw,latest),latest,prior))
    const parser=new OmniTurnText(raw=>{
      const before=supplierSpeech(raw,latest),spoken=choose(raw)
      if(spoken)questions.confirm(spoken,repair)
      if(!spoken||before===spoken)return
      assert.ok(spoken.endsWith('?')&&spoken.length<before.length)
      assert.equal(spokenEdit(spoken,latest,prior),spoken)
      assert.equal(spokenEdit(before,'',prior),before)
      const original=tradeNumbers(before),after=tradeNumbers(spoken)
      if(!original.length){
        ordinary++
        assert.equal(after.length,0)
        assert.doesNotMatch(spoken,/доступен|которые стоит учесть/iu)
        return
      }
      prices++
      const seller=tradeNumbers(latest)
      assert.equal(seller.length,1)
      assert.equal(original.filter(n=>n.role==='percent').length,1)
      assert.equal(after.length,1)
      assert.equal(after[0].value,seller[0].value)
      assert.equal(after[0].value,original.find(n=>n.role==='price')?.value)
      assert.equal(after[0].unit,'RUB/t')
      const item=before.match(/за тонну [\p{L}-]+/iu)?.[0]
      const place=before.match(/(?:с вашего склада|со склада|с места).+?(?=,? вы )/iu)?.[0]
      assert.ok(item&&place&&spoken.includes(item)&&spoken.includes(place))
      assert.equal(spokenEdit(before,latest,''),before)
    })
    for(const delta of line.text)parser.text({delta},false)
    parser.text({text:line.text},true)
    parser.complete()
  }
  assert.ok(ordinary>=2&&prices>=2)
  t.diagnostic('Обычные вопросы · '+ordinary+', сверки цены · '+prices)
})

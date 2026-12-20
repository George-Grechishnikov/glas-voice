import test from 'node:test'
import assert from 'node:assert/strict'
import {existsSync,readFileSync} from 'node:fs'
import {QuestionHistory} from '../../sip-lab/voice/intro-state.ts'
import {campaignVoices,type State} from '../shared.ts'
import {norm,tradeNumbers} from '../server/analysis-language.ts'
import {cropIds,type Spoken} from '../server/conversation-patterns.ts'
import {livePlan} from '../server/live-conversation.ts'
import {priceStep} from '../server/price-clarity.ts'
import {asksInclusion} from '../language/tax.ts'

// Local, de-identified recordings only. No raw phrases in the repository,
// no dependency on the speech or chat provider.
const current=new URL('../.runtime/giga-context/primaryVoice-replay.json',import.meta.url)
const earlier=new URL('../.runtime/giga-context/sources/primaryVoice.jsonl',import.meta.url)

function inspect(items:Spoken[]){
  const questions=new QuestionHistory()
  for(const line of items)if(line.speaker==='assistant')questions.confirm(line.text)
  const user=items.at(-1)!
  assert.equal(user.speaker,'user')
  const received=tradeNumbers(user.text)
  const request=items.findLast(line=>line.speaker==='assistant')?.text??''
  const cut=items.at(-2)?.speaker==='user'
  const fragmented=received.length>1||cut&&received.length===1
  let outcome:string|undefined
  for(const voice of campaignVoices){
    const step=priceStep('sum',items,user.text,questions.lastHeard,voice)
    if(!/за тонну/u.test(request)||!received.length){assert.ok(!step);continue}
    if(fragmented){
      assert.ok(step?.repair&&step.repair.endsWith('?'))
      assert.ok(!tradeNumbers(step.repair).length&&!/копе|ндс/iu.test(step.repair))
      outcome='clarification'
      continue
    }
    if(!step)continue
    assert.ok(!step.repair)
    const expected=/без ндс|ндс не включен|с ндс/u.test(norm(user.text))?'priceHeard':'askTax'
    assert.equal(step.move,expected)
    const plan=livePlan(items,user.text,questions.lastHeard,'','Europe/Moscow',undefined,undefined,voice)
    assert.equal(plan.move,expected)
    assert.ok(!plan.priceRepair)
    assert.match(plan.instructions,/Не повторяй/u)
    if(expected==='askTax'){
      const replay=plan.guard('Тогда уточните, пожалуйста, окончательную цену с учётом всех налогов.')
      assert.equal(asksInclusion(replay),true)
      const direct=livePlan(items,user.text,questions.lastHeard,'','Europe/Moscow',undefined,undefined,voice)
      assert.equal(direct.guard('Эта цена включает НДС?'),'Эта цена включает НДС?')
    }
    outcome=expected
  }
  return outcome
}

test('Звонок Гласа · сбивчивые цены уточняются без суммы, ясная поправка принята без сверки',
 {skip:!existsSync(current)&&'Нет локальной расшифровки'},()=>{
  const lines:Spoken[]=JSON.parse(readFileSync(current,'utf8'))
  const outcomes=lines.flatMap((line,i)=>line.speaker==='user'?[inspect(lines.slice(0,i+1))]:[])
  assert.ok(outcomes.includes('clarification')&&outcomes.includes('priceHeard'))
})

test('Другой разговор · налоговый режим определяется словами собеседника',
 {skip:!existsSync(earlier)&&'Нет локального архива'},()=>{
  const outcomes=readFileSync(earlier,'utf8').trim().split('\n').map(line=>{
    const messages:{role:'assistant'|'user'|'system',content:string}[]=JSON.parse(line).messages
    return inspect(messages.flatMap(row=>row.role==='system'?[]:[{speaker:row.role,text:row.content}]))
  })
  assert.ok(outcomes.includes('priceHeard')&&outcomes.includes('askTax'))
})

if(process.env.GLAS_TEST_LOCAL_OFFERS==='1')test('Архив звонков · не повторять продавцу услышанные цены даже при двух позициях',async t=>{
  const res=await fetch('http://127.0.0.1:4343/api/state',{redirect:'error',signal:AbortSignal.timeout(6000)})
  assert.ok(res.ok)
  const {calls}:State=await res.json()
  let rates=0,multiple=0,prevented=0
  for(const call of calls){
    if(!call.giga||!call.ended)continue
    const history:Spoken[]=[],questions=new QuestionHistory()
    for(const [i,line] of call.transcript.entries()){
      history.push(line)
      if(line.speaker==='assistant'){questions.confirm(line.text);continue}
      const step=priceStep('sum',history,line.text,questions.lastHeard,'omni')
      if(!step?.move)continue
      const plan=livePlan(history,line.text,questions.lastHeard,'','Europe/Moscow')
      if(plan.move!==step.move)continue
      rates++
      const prices=tradeNumbers(line.text).filter(n=>n.role==='price')
      if(prices.length>1&&cropIds(line.text).length===prices.length)multiple++
      const reply=call.transcript[i+1]
      if(reply?.speaker!=='assistant'||!tradeNumbers(reply.text).length)continue
      const spoken=plan.guard(reply.text)
      assert.ok(spoken&&!tradeNumbers(spoken).length&&!/рубл|верно|подтверд/iu.test(spoken))
      prevented++
    }
  }
  assert.ok(rates&&multiple&&prevented)
  t.diagnostic('Реплик с ценами '+rates+', с несколькими культурами '+multiple+', убрано повторов '+prevented)
})

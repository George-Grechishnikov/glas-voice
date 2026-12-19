import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {test} from 'node:test'
import {callRefusal,conversationRefusal,endConversation,isDoNotCall} from '../server/refusal-language.ts'
import type {State} from '../shared.ts'

test('Сценарий Агроцентр · запрет из прямой речи отличается от цитирования в инструкции',()=>{
  const {instructions}=JSON.parse(readFileSync(new URL('../server/procurement.json',import.meta.url),'utf8'))
  const rule=String(instructions).split('\n').find(line=>line.includes('«Не звоните»'))
  assert.ok(rule)
  const direct=rule.match(/«([^»]+)»/u)?.[1]
  assert.ok(direct)
  assert.ok(isDoNotCall(direct))
  assert.ok(!endConversation(direct))
  assert.ok(!isDoNotCall(rule)&&!endConversation(rule))
})

// These written examples are explicitly synthetic. Do not mix them with
// the recordings, generate timecodes or use the agent's speech as evidence.
const script=process.env.GLAS_DIALOGUES
if(script)test('50 предоставленных сценариев · запрет не путается с переносом, отсутствием товара и отказом писать',()=>{
  const blocks=readFileSync(script,'utf8').split(/^(?=\d\d\. )/mu).slice(1)
  const statements=blocks.flatMap(block=>Array.from(block.matchAll(/^Собеседник: (.+)$/gmu),
    ([,text])=>({id:Number(block.slice(0,2)),text})))
  assert.equal(blocks.length,50)
  assert.equal(statements.length,197)
  const matches=(fn:(text:string)=>boolean)=>statements.filter(s=>fn(s.text)).map(s=>s.id)
  assert.deepEqual(matches(isDoNotCall),[40,43,44,46,49])
  assert.deepEqual(matches(endConversation),[])
  // Split actual words from the provided scripts at the negation or verb.
  // Use character offsets for ordering only, not simulated audio timings.
  const refusals=statements.filter(s=>isDoNotCall(s.text))
  for(const {text} of refusals){
    const at=text.search(/(?<=не )(?=(?:пере)?звон|перезван)|(?<=удалите )(?=меня)/iu)
    assert.ok(at>0)
    const first={speaker:'user' as const,text:text.slice(0,at).trimEnd(),ms:0}
    const last={speaker:'user' as const,text:text.slice(at),ms:at}
    const proof=callRefusal([first,last])
    assert.equal(proof?.kind,'ban')
    assert.equal(proof?.line,first)
    assert.equal(proof?.continuation,last)
    assert.ok(!callRefusal([first,{...last,source:'local'}]))
    assert.ok(!callRefusal([first,{...last,speaker:'assistant'}]))
  }
})

// Replay only the operator-selected local recording. No raw phrases,
// call IDs, media or contact data should be copied to the repository.
const target=process.env.GLAS_TEST_REFUSAL_CALL
if(target)test('Архив · просьба закончить разговор не блокирует номер, предшествующая брань не прерывает звонок',async t=>{
  const res=await fetch('http://127.0.0.1:4343/api/state',{redirect:'error',signal:AbortSignal.timeout(6000)})
  assert.ok(res.ok)
  const state:State=await res.json()
  const call=state.calls.find(c=>c.id===target)
  assert.ok(call?.ended&&call.recording)
  const lines=call.transcript
  const snapshot=JSON.stringify(lines)
  const end=lines.findLastIndex(l=>l.speaker==='user'&&l.source!=='local')
  assert.ok(end>0)
  assert.ok(lines.slice(0,end).some(l=>l.speaker==='user'&&/бля[дт]/iu.test(l.text)))
  assert.ok(lines.slice(0,end).every(l=>l.speaker!=='user'||l.source==='local'||!endConversation(l.text)))
  assert.ok(!conversationRefusal(lines.slice(0,end)))
  assert.ok(!isDoNotCall(lines[end].text)&&endConversation(lines[end].text))
  assert.ok(conversationRefusal(lines)===lines[end])
  assert.ok(lines.every(l=>l.speaker!=='user'||!isDoNotCall(l.text)))
  assert.ok(snapshot===JSON.stringify(lines))
  const all=state.calls.flatMap(c=>c.transcript.filter(l=>l.speaker==='user'&&l.source!=='local'))
  t.diagnostic('Архив. Звонков — '+state.calls.length+', реплик — '+all.length+
    ', запретов — '+all.filter(l=>isDoNotCall(l.text)).length+
    ', просьб закончить — '+state.calls.filter(c=>conversationRefusal(c.transcript)).length)
})

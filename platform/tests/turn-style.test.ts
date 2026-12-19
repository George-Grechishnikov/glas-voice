import test from 'node:test'
import assert from 'node:assert/strict'
import {setImmediate as tick} from 'node:timers/promises'
import {readFileSync} from 'node:fs'
import {validate} from '../server/domain.ts'
import {procurementFocus,procurementTurn,procurementOpening,yandexInstructions} from '../server/dialogue.ts'
import {supplierSpeech} from '../server/commercial.ts'
import {IntroState,QuestionHistory,pickupGreeting} from '../../sip-lab/voice/intro-state.ts'
import {hearingPrompt,repairEcho} from '../../sip-lab/voice/repair.ts'
import {tradeNumbers} from '../server/analysis-language.ts'
import {campaignInstructions} from '../../sip-lab/voice/campaign.ts'
import {YandexDialog} from '../../sip-lab/voice/yandex-dialog.ts'
import {introduction,introductionFor,optOutFor} from '../../sip-lab/voice/local-profile.ts'
import {campaignVoices,spokenVoiceName,voiceName,type State} from '../shared.ts'

const profile=validate(JSON.parse(readFileSync(new URL('../server/procurement.json',import.meta.url),'utf8')))
const notice=procurementOpening(profile)!
const instructions=campaignInstructions({instructions:yandexInstructions(profile),speechkit:true},'omni',true)
for(const voice of campaignVoices)test(voiceName(voice)+' · продолжение вступления и отказ от звонков',async t=>{
  const c={...profile,phone:{...profile.phone,voice}}
  const opening=introductionFor(voice)
  const prompt=campaignInstructions({instructions:yandexInstructions(c),openingNotice:notice,speechkit:true},voice)
  assert.ok(prompt.includes('Меня зовут '+spokenVoiceName(voice)))
  assert.doesNotMatch(prompt,voice==='eva'?/Глас|мужском роде/u:/Ева|женском роде/u)
  const memory=new IntroState()
  assert.equal(memory.remainingNotice(notice),undefined)
  memory.confirm(opening)
  assert.equal(memory.remainingNotice(notice),notice)
  const api=new YandexDialog(prompt,[],async()=>{assert.fail('Локальное уведомление не требует API')},opening+' '+notice,voice)
  t.after(()=>api.close())
  const out:string[]=[]
  api.on('message',raw=>{
    const event=JSON.parse(raw.toString())
    if(event.type==='response.done')out.push(event.response.output[0].content[0].text)
  })
  const post=(purpose:string,resumeNotice?:string)=>api.send(JSON.stringify({
    type:'response.create',response:{metadata:{purpose},tool_choice:'none',resumeNotice}
  }))
  post('opening')
  await tick()
  assert.equal(out[0],opening+' '+notice)
  assert.throws(()=>post('caller',notice))
  assert.throws(()=>post('clarify',opening))
  post('clarify',memory.remainingNotice(notice))
  await tick()
  assert.equal(out[1],notice)
  assert.doesNotMatch(out[1],/Меня зовут/)
  memory.confirm(notice.split('. ')[0]+'.')
  assert.equal(memory.remainingNotice(notice),notice.slice(notice.indexOf('. ')+2))
  memory.confirm(notice)
  assert.equal(memory.remainingNotice(notice),undefined)
  assert.equal(memory.filter(opening,'',2),null)
  post('opt_out')
  await tick()
  assert.equal(out[2],optOutFor(voice))
})
test('Агроцентр · короткие ответы из скрипта не запускают вопросы о партии при отказе или расчёте',()=>{
  assert.ok(instructions.includes(profile.instructions))
  assert.doesNotMatch(instructions,/до восьми слов|Одна короткая фраза, один вопрос/)
  for(const words of ['Не звоните','Занят','Ничего нет','Я же говорю, сначала назовите свою цену']){
    assert.ok(profile.instructions.includes(words))
    assert.equal(procurementTurn(words,''),'')
    assert.equal(procurementFocus(words,notice,''),undefined)
  }
})

// Playback-only regression. Use the actual preceding turns, including
// recognition failures. Do not copy the contact's speech into source.
const recorded=process.env.GLAS_TEST_REPAIR_STARTED
if(recorded)test('Глас · прерванное начало, потеря фразы, общий вес и смена темы',async t=>{
  const res=await fetch('http://127.0.0.1:4343/api/state',{redirect:'error',signal:AbortSignal.timeout(6000)})
  const state:State=await res.json()
  const call=state.calls.find(c=>c.started===recorded)
  assert.ok(call?.ended&&call.recording&&call.yandexOnly)
  const lines=call.transcript
  const initial=JSON.stringify(call)
  const memory=new IntroState(),questions=new QuestionHistory()
  memory.confirm(lines[0].text)
  const greeting=lines[1].text
  assert.ok(pickupGreeting(greeting)&&memory.hasName)
  const local=new YandexDialog(instructions,[],async()=>assert.fail('Запрос в сеть запрещён'),introduction+' '+notice)
  t.after(()=>local.close())
  const out:string[]=[]
  local.on('message',raw=>{
    const e=JSON.parse(raw.toString())
    if(e.type==='response.done')out.push(e.response.output[0].content[0].text)
  })
  const caller=(text:string)=>local.send(JSON.stringify({type:'conversation.item.create',
    item:{type:'message',role:'user',content:[{type:'input_text',text}]}}))
  const resume=()=>local.send(JSON.stringify({type:'response.create',response:{metadata:{purpose:'caller'},
    tool_choice:'none',resumeNotice:memory.remainingNotice(notice)}}))
  caller(greeting)
  resume()
  await tick()
  assert.deepEqual(out,[notice])
  caller(lines[4].text)
  assert.throws(resume)
  const repeated=lines[3].text
  let prev='',skips=0,repairs=0,asides=0
  const subjects=new Set<string>()
  for(const [i,line] of lines.entries()){
    if(line.speaker==='assistant'){
      const repair=line.text===repeated
      if(repair){
        const q=questions.lastHeard
        const instruction=hearingPrompt(q,questions.repairCount)
        assert.ok(q&&!instruction.includes(q))
        // The word limit belongs to the instruction, not to an offer.
        assert.ok(tradeNumbers(instruction).every(n=>n.role==='other'))
        subjects.add(instruction)
        if(repairs++){
          assert.equal(questions.filter(line.text,'',true),null)
          const echo=repairEcho(q)
          assert.ok(echo&&echo!==repeated&&questions.filter(echo,'',true))
        }
        questions.confirm(line.text,true)
        assert.equal(questions.lastHeard,q)
        prev=''
      }else questions.confirm(line.text)
      continue
    }
    const plan=procurementFocus(line.text,questions.lastHeard,prev)
    if(plan){
      assert.ok(!plan.instructions.includes(line.text)&&plan.instructions.length<800)
      assert.equal(procurementFocus('Не звоните',questions.lastHeard,prev),undefined)
      if(plan.guard){
        const proposed=lines[i+1].text
        const spoken=plan.guard(proposed)
        assert.notEqual(spoken,proposed)
        assert.ok(spoken.endsWith('?'))
        assert.match(spoken,/всего.*кажд/u)
        assert.deepEqual(tradeNumbers(spoken),tradeNumbers(prev))
        assert.equal(procurementFocus(line.text,questions.lastHeard,''),undefined)
        skips++
      }else{
        assert.match(plan.instructions,/шутку/u)
        assert.doesNotMatch(plan.instructions,/анкеты|класс|НДС/u)
        asides++
      }
    }
    prev=line.text
  }
  assert.equal(subjects.size,3)
  assert.equal(skips,1)
  assert.equal(asides,1)
  assert.equal(JSON.stringify(call),initial)
})
// Optional read-only replay. No unreviewed ASR proposals, generated customer
// text, account credentials or text API calls.
const started=process.env.GLAS_TEST_STYLE_STARTED
if(started)test('Глас · выбор партии, объём и оценка класса в реальном диалоге',async t=>{
  const r=await fetch('http://127.0.0.1:4343/api/state',{redirect:'error',signal:AbortSignal.timeout(6000)})
  assert.ok(r.ok)
  const state:State=await r.json()
  const call=state.calls.find(c=>c.started===started)
  assert.ok(call?.recording&&call.ended&&call.yandexOnly)
  const questions=new QuestionHistory()
  const guides:string[]=[]
  const seen:string[]=[]
  for(const line of call.transcript){
    if(line.speaker==='assistant'){questions.confirm(line.text);continue}
    const hint=procurementTurn(line.text,questions.lastHeard)
    if(!hint)continue
    assert.ok(!hint.includes(line.text))
    assert.doesNotMatch(hint,/Глас|пшениц|ов[её]с|ячмен|тонн|\d/iu)
    guides.push(hint)
    const api=new YandexDialog(instructions,[],async body=>{
      seen.push(body.messages[0].content!)
      // Inspect a real submitted payload, then stop without a network response.
      throw Error('offline')
    })
    api.on('message',()=>{})
    try{
      api.send(JSON.stringify({type:'conversation.item.create',item:{type:'message',role:'user',content:[{type:'input_text',text:line.text}]}}))
      for(const guidance of [hint,undefined]){
        api.send(JSON.stringify({type:'response.create',response:{metadata:{purpose:'caller'},turnGuidance:guidance}}))
        await tick()
      }
      assert.ok(seen.at(-2)?.endsWith(hint))
      assert.equal(seen.at(-1),instructions)
    }finally{api.close()}
  }
  assert.ok(guides.some(s=>s.includes('выбор')))
  assert.ok(guides.some(s=>s.includes('Сверь')))
  assert.ok(guides.some(s=>s.includes('класса')))
  const actual=call.transcript.find(l=>l.speaker==='assistant'&&l.text.includes('класс'))
  assert.ok(actual)
  assert.equal(supplierSpeech(actual.text,''),actual.text)
  t.diagnostic('Реплик с отдельной инструкцией по смыслу — '+guides.length)
})

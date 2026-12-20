import {test} from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {setImmediate as tick} from 'node:timers/promises'
import {libraryFile,questionRow,safeQuestion,styleExample} from '../server/dialogue-library.ts'
import {cropIds,unclearOffer} from '../server/conversation-patterns.ts'
import {conversationFor,livePlan,styleAvailable} from '../server/live-conversation.ts'
import {examples,parseConversations} from '../scripts/learn-conversation.ts'
import {IntroState,QuestionHistory} from '../../sip-lab/voice/intro-state.ts'
import {singleQuestion} from '../../sip-lab/voice/omni-output.ts'
import {OmniTurnText} from '../../sip-lab/voice/omni-turn.ts'
import {YandexDialog} from '../../sip-lab/voice/yandex-dialog.ts'
import {supplierSpeech} from '../server/commercial.ts'
import type {State} from '../shared.ts'
import {procurementOpening} from '../server/dialogue.ts'
import {introduction} from '../../sip-lab/voice/local-profile.ts'
import {archiveVersions} from './archived-config.ts'

const path=process.env.GLAS_DIALOGUES
if(path)test('База содержит обезличенные вопросы закупщика. При слабом совпадении примера нет',t=>{
  const ds=parseConversations(readFileSync(path,'utf8'))
  const rows=ds.flatMap(lines=>examples(lines).flatMap((data,i)=>{
    const row=questionRow(data,lines[2*i+2].text)
    return row?[row]:[]
  }))
  assert.ok(rows.length)
  if(process.env.GLAS_TEST_LIBRARY)assert.deepEqual(JSON.parse(readFileSync(libraryFile,'utf8')),rows)
  for(const row of rows){
    assert.deepEqual(Object.keys(row).sort(),['features','question','topic'])
    assert.ok(safeQuestion(row.question))
    assert.ok(!cropIds(row.question).length)
    assert.doesNotMatch(row.question,/[\d@:«»]/u)
    assert.ok(styleExample(row.features,row.topic,'',rows))
    assert.notEqual(styleExample(row.features,row.topic,row.question,rows),row.question)
    assert.equal(styleExample([],row.topic,'',rows),undefined)
    assert.equal(styleExample(row.features,'recoverList','',rows),undefined)
  }
  assert.ok(!ds.flat().some(l=>l.speaker==='user'&&unclearOffer(l.text)))
  const config=JSON.parse(readFileSync(new URL('../server/procurement.json',import.meta.url),'utf8'))
  const notice=procurementOpening(config)!
  assert.ok(notice)
  assert.doesNotMatch(notice,/робот|автомати/iu)
  const intro=new IntroState()
  intro.confirm(introduction+' '+notice)
  assert.ok(intro.hasName&&intro.disclosed)
  const direct=ds.find(lines=>lines[1].text.includes('робот'))!
  const plan=livePlan(direct.slice(0,2),direct[1].text,direct[0].text,'',config.phone.timezone)
  assert.equal(plan.move,'identity')
  const honest=plan.guard(direct[2].text)
  assert.match(honest,/автоматическ/iu)
  assert.equal(intro.filter(honest,direct[1].text,1),honest)
  t.diagnostic(JSON.stringify({contexts:rows.length,questions:new Set(rows.map(r=>r.question)).size}))
})

async function state(){
  const res=await fetch('http://127.0.0.1:4343/api/state',{redirect:'error',signal:AbortSignal.timeout(6000)})
  assert.ok(res.ok)
  return await res.json() as State
}
const started=process.env.GLAS_TEST_ASR_STARTED
if(started)test('Сбой распознавания · неизвестные слова не подсказывают ответ и не теряются в истории',async()=>{
  const st=await state(),call=st.calls.find(c=>c.started===started)!
  const lines=call.transcript,i=lines.findIndex(l=>l.speaker==='user'&&unclearOffer(l.text))
  assert.ok(i>0&&lines[i+1].speaker==='assistant')
  const history=lines.slice(0,i+1),user=lines[i].text,known=cropIds(user)
  const plan=()=>livePlan(history,user,lines[i-1].text,lines[i-2].text,'Europe/Moscow')
  const p=plan()
  assert.ok(p.move==='recoverList'&&p.brief&&p.briefOnly)
  const sent:Parameters<ConstructorParameters<typeof YandexDialog>[2]>[0][]=[]
  const api=new YandexDialog(p.instructions,[],async body=>{sent.push(body);throw Error('offline')})
  const send=(o:object)=>api.send(JSON.stringify(o))
  for(const {speaker:role,text} of history)
    send({type:'conversation.item.create',item:{type:'message',role,content:[{type:role==='user'?'input_text':'output_text',text}]}})
  const metadata={purpose:'caller',turn:'1',request:'manual_1'}
  assert.throws(()=>send({type:'response.create',response:{metadata,briefOnly:true}}))
  send({type:'response.create',response:{metadata,briefOnly:true,brief:p.brief,tool_choice:'none'}})
  await tick()
  send({type:'response.create',response:{metadata}})
  await tick()
  api.close()
  assert.equal(sent[0].messages.length,2)
  assert.equal(sent[0].messages[1].content,p.brief)
  assert.deepEqual(Object.values(JSON.parse(p.brief)).flat(),user.toLowerCase().match(/[а-яё]+/gu)!.filter(w=>cropIds(w).length))
  assert.deepEqual(sent[1].messages.slice(1).map(m=>m.content),history.map(l=>l.text))
  // Actual rejected and accepted completions from the authorized text probe.
  for(const text of [lines[i+1].text,'Услышал про пшеницу. А что насчёт чечевицы?','Пшеница, говорите?']){
    const check=plan(),parts:string[]=[],choose=singleQuestion(check.guard)
    const parser=new OmniTurnText(x=>{const out=choose(x);if(out)parts.push(out)})
    for(const delta of text)parser.text({delta},false)
    parser.text({text},true);parser.complete()
    assert.equal(check.blocked,'unclearList')
    assert.equal(parts.length,1)
    assert.match(parts[0],/что ещ[её]/iu)
    assert.ok(cropIds(parts[0]).every(id=>known.includes(id)))
  }
  const ok='Вы сказали про пшеницу, что ещё?'
  assert.equal(plan().guard(ok),ok)
})

if(process.env.GLAS_TEST_HISTORY)test('Прошлые разговоры с Яндексом · проверка до синтеза, без записи в карточки',async t=>{
  const st=await state(),before=JSON.stringify(st)
  const stats={calls:0,user:0,planned:0,form:0,subject:0,hint:0,proposed:0,blocked:0}
  const reasons:Record<string,number>={}
  const published=archiveVersions()
  for(const c of st.calls){
    if(!c.yandexOnly||!c.ended||!c.transcript.length)continue
    const config=await published(c)
    if(!styleAvailable(config))continue
    const planFor=conversationFor(config)
    const identity=new IntroState(),questions=new QuestionHistory()
    stats.calls++
    let previous=''
    for(const [i,l] of c.transcript.entries()){
      const prev=c.transcript[i-1]
      if(l.speaker==='assistant'){
        const repair=prev?.speaker==='assistant'&&!!c.transcriptState?.gaps.some(g=>g.reason==='empty_transcript'&&g.ms>prev.ms&&g.ms<l.ms)
        identity.confirm(l.text);questions.confirm(l.text,repair)
        if(repair)previous=''
        continue
      }
      stats.user++
      if(!identity.disclosed)continue
      const plan=planFor(l.text,questions.lastHeard,previous,c.transcript.slice(0,i+1),true)
      previous=l.text
      if(!plan?.move)continue
      stats.planned++
      if(plan.shape)stats.form++
      if(plan.subject)stats.subject++
      if('styleHint' in plan&&plan.styleHint)stats.hint++
      const raw=c.transcript[i+1]
      if(raw?.speaker!=='assistant')continue
      stats.proposed++
      const choose=singleQuestion(x=>plan.guard(supplierSpeech(x,l.text))),parts:string[]=[]
      const parser=new OmniTurnText(x=>{const f=choose(x);if(f)parts.push(f)})
      for(const delta of raw.text)parser.text({delta},false)
      parser.text({text:raw.text},true);parser.complete()
      if(!plan.blocked)continue
      stats.blocked++
      reasons[plan.blocked]=(reasons[plan.blocked]??0)+1
      assert.ok(parts.length>0&&parts.join(' ')!==raw.text)
      if(plan.blocked==='unit')assert.doesNotMatch(parts.join(' '),/тонн|цен[ауы]|качеств|ндс/iu)
      if(plan.blocked==='aside')assert.doesNotMatch(parts.join(' '),/\?/u)
      if(plan.blocked==='indicator')assert.doesNotMatch(parts.join(' '),/рубл|тонн|цен[уыа]/iu)
    }
  }
  assert.ok(stats.calls&&stats.planned&&stats.proposed)
  assert.ok(before===JSON.stringify(st))
  t.diagnostic(JSON.stringify({stats,reasons}))
})

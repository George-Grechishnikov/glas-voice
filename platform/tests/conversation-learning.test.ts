import {test} from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {setImmediate as tick} from 'node:timers/promises'
import {examples,fit,parseConversations} from '../scripts/learn-conversation.ts'
import {conversationFor,livePlan,styleAvailable} from '../server/live-conversation.ts'
import {cropIds,describe,predict,predictSubject,type Profile} from '../server/conversation-patterns.ts'
import {instructions,procurementOpening,yandexInstructions} from '../server/dialogue.ts'
import {supplierSpeech} from '../server/commercial.ts'
import {fixedPhrasesFor,introductionFor} from '../../sip-lab/voice/local-profile.ts'
import {IntroState,QuestionHistory} from '../../sip-lab/voice/intro-state.ts'
import {YandexDialog} from '../../sip-lab/voice/yandex-dialog.ts'
import type {State,Config} from '../shared.ts'

const raw=readFileSync(new URL('../server/procurement-style.json',import.meta.url),'utf8')
const model:Profile=JSON.parse(raw)
const config:Config=JSON.parse(readFileSync(new URL('../server/procurement.json',import.meta.url),'utf8'))
test('Профиль хранит только веса и агрегаты манеры без текстов и карточек',()=>{
  assert.equal(model.version,2)
  assert.equal(model.dialogs,50)
  assert.equal(model.replies,197)
  assert.deepEqual(Object.keys(model).sort(),['dialogs','form','median','p90','replies','style','subject','version'])
  assert.doesNotMatch(raw,/[а-яё@]/iu)
  assert.deepEqual(model.form.labels,['ask','check','respond'])
  for(const {labels,weights} of [model.form,model.subject]){
    assert.deepEqual(labels,[...new Set(labels)].sort())
    assert.ok(labels.every(x=>/^[a-z]+$/u.test(x)))
    assert.ok(weights.bias)
    for(const [key,row] of Object.entries(weights)){
      assert.match(key,/^(?:bias|[qsh]:[a-zA-Z_]+)$/u)
      assert.equal(row.length,labels.length)
      assert.ok(row.every(Number.isFinite))
    }
  }
  for(const [key,value] of Object.entries(model.style)){
    assert.match(key,/^(?:ask|respond|check)(?:\/[a-z]+)?$/u)
    assert.deepEqual(Object.keys(value).sort(),['length','linked'])
    assert.ok(Number.isInteger(value.length)&&value.length>0)
    assert.equal(typeof value.linked,'boolean')
  }
  assert.equal(predict(model,[]),undefined)
  assert.equal(predictSubject(model,[]),undefined)
})

test('Уточнение реплики не перезаписывает инструкции другой кампании',()=>{
  assert.equal(styleAvailable(config),true)
  const edited={...config,instructions:config.goal}
  assert.equal(styleAvailable(edited),false)
  assert.equal(conversationFor(edited)('Занят','','',[],true),undefined)
  assert.equal(conversationFor(config)('','','',[],false),undefined)
})

// Questions and short cues from the published Агроцентр script. Exercise
// the same two identities independently, without a call or a transcript.
test('Оба голоса сохраняют имя и род в сценарии, отдельной реплике и запасном ответе',()=>{
  const identity='кто звонит',counter='Я же говорю, сначала назовите свою цену'
  const price='Если мы сами заберём всю партию, сколько хотите за тонну с места?'
  for(const cue of [identity,counter,price])assert.ok(config.instructions.includes(cue))
  for(const voice of ['omni','eva'] as const){
    const c={...config,phone:{...config.phone,voice}}
    const plan=conversationFor(c)
    const eva=voice==='eva',name=eva?'Ева':'Глас'
    const notice=procurementOpening(c)!
    const who=plan(identity,notice,'',[],true)
    assert.ok(who?.move==='identity')
    const busy=plan('Занят',notice,'',[],true)
    assert.ok(busy?.move==='time')
    for(const text of [instructions(c,undefined),yandexInstructions(c),who.instructions,busy.instructions]){
      assert.ok(text.includes(name))
      assert.match(text,eva?/в женском роде/u:/в мужском роде/u)
      assert.doesNotMatch(text,eva?/Глас|в мужском роде/u:/Ева|в женском роде/u)
    }
    const wrong=introductionFor(eva?'omni':'eva')
    assert.equal(who.guard(wrong),name+', отдел закупок «Агроцентр».')
    assert.equal(who.blocked,'identity')
    const corrected=plan(identity,notice,'',[],true)
    assert.ok(corrected?.move==='identity')
    const answer=introductionFor(voice)
    assert.equal(corrected.guard(answer),answer)
    assert.equal(corrected.blocked,undefined)
    const response=supplierSpeech(price,counter,voice)
    assert.match(response,eva?/^Поняла вас\./u:/^Понял вас\./u)
    assert.ok(fixedPhrasesFor(voice).includes(response))
  }
})

test('Отдельное уточнение о вывозе сохраняет голос до и после вступления, в том числе в изменённой кампании',()=>{
  // Fragment of the Агроцентр whole-lot condition in spoken-price.test.ts.
  const cue='Если заберёте все',question='А откуда именно забирать?'
  const c:Config={...config,phone:{...config.phone,voice:'eva'}}
  for(const campaign of [c,{...c,instructions:c.goal}]){
    const plan=conversationFor(campaign)
    for(const disclosed of [false,true]){
      const focus=plan(cue,question,'',[],disclosed)
      assert.ok(focus)
      assert.match(focus.instructions,/Ева.*женском роде/u)
      assert.doesNotMatch(focus.instructions,/Глас|мужском роде/u)
    }
  }
})

const source=process.env.GLAS_DIALOGUES
const allowedTopics={
  offer:/прода|культур/u,place:/откуда|забира/u,volume:/сколько|объём/u,
  quality:/качеств|класс/u,price:/тонну|цен/u,tax:/НДС/u
}
if(source)test('Обучение воспроизводимо. На каждой проверке исключён весь диалог',t=>{
  const dialogs=parseConversations(readFileSync(source,'utf8'))
  const groups=dialogs.map(examples)
  assert.deepEqual(fit(groups),model)
  const forms:string[]=[],topics:string[]=[],applied:string[]=[],appliedForms:string[]=[]
  let matched=0,agreed=0,retained=0,retainedForms=0
  for(const [i,group] of groups.entries()){
    const train=fit(groups.filter((_,k)=>k!==i))
    assert.equal(train.replies,model.replies-group.length)
    for(const [j,row] of group.entries()){
      const lines=dialogs[i],at=2*j+1
      const question=lines.slice(0,at).findLast(l=>l.speaker==='assistant'&&l.text.includes('?'))?.text??''
      const prefix=lines.slice(0,at+1)
      const {features}=describe(prefix,lines[at].text,question)
      assert.deepEqual(row.features,features)
      const guess=predict(train,features)
      if(guess){
        forms.push(row.shape)
        if(guess.shape===row.shape)matched++
      }
      const next=predictSubject(train,features)
      const plan=livePlan(prefix,lines[at].text,question,lines[at-2]?.text??'',config.phone.timezone,train)
      if(plan.shape){
        assert.equal(plan.shape,guess?.shape)
        appliedForms.push(row.shape)
        if(plan.shape===row.shape)retainedForms++
      }
      const label=row.shape==='ask'?row.topic:row.shape
      if(next){
        assert.ok(Object.hasOwn(allowedTopics,next.topic))
        topics.push(label)
        if(next.topic===label)agreed++
      }
      if(plan.subject){
        assert.equal(plan.subject,next?.topic)
        applied.push(label)
        if(plan.subject===label)retained++
      }
    }
  }
  // Compare to the best single constant answer on the same accepted subset.
  for(const [name,labels,correct] of [
    ['form',forms,matched],['subject',topics,agreed],
    ['appliedForm',appliedForms,retainedForms],['appliedSubject',applied,retained]
  ] as const){
    const most=Math.max(...[...new Set(labels)].map(k=>labels.filter(x=>x===k).length))
    assert.ok(labels.length>0&&correct>most)
    t.diagnostic(JSON.stringify({name,correct,used:labels.length,abstained:model.replies-labels.length,most}))
  }
  assert.ok(forms.length>model.replies*.7)
})

if(source)test('План разговора использует тему модели лишь при отсутствии конфликта с правилами',t=>{
  // Exercise the shipped profile and its gates separately from held-out scoring.
  const used=new Set<string>()
  let applied=0,blocked=0
  for(const lines of parseConversations(readFileSync(source,'utf8'))){
    let question='',previous=''
    for(const [i,line] of lines.entries()){
      if(line.speaker==='assistant'){
        if(line.text.includes('?'))question=line.text
        continue
      }
      const prefix=lines.slice(0,i+1)
      const ctx=describe(prefix,line.text,question)
      const predicted=predictSubject(model,ctx.features)
      const plan=livePlan(prefix,line.text,question,previous,config.phone.timezone)
      previous=line.text
      if(!plan.subject){
        if(predicted)blocked++
        continue
      }
      assert.equal(plan.subject,predicted?.topic)
      assert.ok(!ctx.trace.has('lots')&&!ctx.flags.has('addressed')&&!ctx.flags.has('correct')&&!ctx.flags.has('unknown'))
      assert.match(plan.instructions.split('\n').at(-1)!,allowedTopics[plan.subject])
      used.add(plan.subject)
      applied++
    }
  }
  assert.ok(used.size>1&&blocked>0)
  t.diagnostic(JSON.stringify({applied,blocked,subjects:[...used]}))
})

const started=process.env.GLAS_TEST_SPOKEN_STARTED
if(started)test('Состояние разговора восстанавливается по произнесённому префиксу. Контекст одного хода не меняет историю',async t=>{
  const res=await fetch('http://127.0.0.1:4343/api/state',{redirect:'error',signal:AbortSignal.timeout(6000)})
  assert.ok(res.ok)
  const st:State=await res.json(),call=st.calls.find(c=>c.started===started)
  assert.ok(call?.ended&&call.yandexOnly)
  const lines=call.transcript,unchanged=structuredClone(lines)
  const identity=new IntroState(),questions=new QuestionHistory(),moves:string[]=[]
  let prior='',corrections=0,offTopic=0
  for(const [i,line] of lines.entries()){
    if(line.speaker==='assistant'){
      const prev=lines[i-1]
      const repair=prev?.speaker==='assistant'&&!!call.transcriptState?.gaps.some(g=>
        g.reason==='empty_transcript'&&g.ms>prev.ms&&g.ms<line.ms)
      questions.confirm(line.text,repair)
      identity.confirm(line.text)
      if(repair)prior=''
      continue
    }
    assert.ok(identity.disclosed)
    const prefix=lines.slice(0,i+1)
    const plan=livePlan(prefix,line.text,questions.lastHeard,prior,config.phone.timezone)
    moves.push(plan.move)
    prior=line.text
    assert.ok(!plan.endAfterReply)
    assert.doesNotMatch(plan.instructions,/end_call|TOOLCALLSTART/iu)
    if(!plan.brief)continue
    for(const turn of prefix.filter(l=>l.speaker==='user')){
      assert.ok(!plan.instructions.includes(turn.text))
    }
    if(plan.move==='repair'||plan.move==='sum'||plan.move==='askTax'){
      const note=JSON.parse(plan.brief)
      assert.equal(note['Упоминали без разбора'].length,2)
      const offer=prefix.find(l=>l.speaker==='user'&&cropIds(l.text).length===3)!
      assert.deepEqual(cropIds([note['В фокусе'],...note['Упоминали без разбора']].join(' ')),cropIds(offer.text))
      if(plan.move==='repair'){offTopic++;continue}
      corrections++
      if(corrections===1)continue
      // The speaker corrected a price, so the prior readback must stay
      // out of context and we should move directly to the tax question.
      assert.equal(plan.move,'askTax')
      assert.ok(!plan.brief.includes(questions.lastHeard))
      assert.match(note['Последний вопрос'],/за тонну с места/u)
      const bodies:Parameters<ConstructorParameters<typeof YandexDialog>[2]>[0][]=[]
      const api=new YandexDialog(plan.instructions,[],async body=>{
        bodies.push(body)
        throw new Error('offline')
      })
      const send=(o:object)=>api.send(JSON.stringify(o))
      for(const row of prefix)send({type:'conversation.item.create',item:{type:'message',role:row.speaker,
        content:[{type:row.speaker==='user'?'input_text':'output_text',text:row.text}]}})
      const metadata={purpose:'caller',turn:'1',request:'manual_1'}
      const brief=plan.brief
      assert.throws(()=>send({type:'response.create',response:{metadata:{...metadata,purpose:'opening'},brief}}))
      send({type:'response.create',response:{metadata,brief}})
      await tick()
      send({type:'response.create',response:{metadata}})
      await tick()
      api.close()
      const projected=bodies[0].messages,full=bodies[1].messages
      assert.deepEqual(projected.map(m=>m.role),['system','user'])
      assert.equal(projected[0].content,plan.instructions)
      assert.equal(projected[1].content?.split(line.text).length,2)
      assert.equal(full.length,prefix.length+1)
      assert.deepEqual(full.slice(1).map(m=>m.content),prefix.map(l=>l.text))
    }
  }
  assert.ok(moves.includes('unit')&&moves.includes('several')&&moves.includes('aside'))
  assert.ok(corrections>=2&&offTopic>=1)
  assert.deepEqual(lines,unchanged)
  t.diagnostic(moves.join(' → '))
})

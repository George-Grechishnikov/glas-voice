import {test} from 'node:test'
import assert from 'node:assert/strict'
import {existsSync,readFileSync} from 'node:fs'
import {QuestionHistory,IntroState} from '../../sip-lab/voice/intro-state.ts'
import {situationGuide} from '../server/situations.ts'
import {styleAvailable,instructions,yandexInstructions} from '../server/dialogue.ts'
import {supplierSpeech} from '../server/commercial.ts'
import {tradeNumbers} from '../server/analysis-language.ts'
import {colloquialRubles} from '../server/offer-amount.ts'
import {cropIds,questionTopic,type Spoken} from '../server/conversation-patterns.ts'
import type {Config} from '../shared.ts'

const config:Config=JSON.parse(readFileSync(new URL('../server/procurement.json',import.meta.url),'utf8'))
const archive=new URL('../.runtime/giga-context/primaryVoice-replay.json',import.meta.url)

if(process.env.GLAS_TEST_LOCAL_OFFERS==='1')test('Архив · выбор из перечня, сокращённая сумма и непринятая догадка',async()=>{
  const res=await fetch('http://127.0.0.1:4343/api/state',{redirect:'error',signal:AbortSignal.timeout(6000)})
  assert.ok(res.ok)
  const state:import('../shared.ts').State=await res.json()
  const call=state.calls.find(c=>c.gigaSpeechkit&&c.transcript.some(l=>l.speaker==='user'&&/лям /iu.test(l.text))&&
    c.transcript.some(l=>l.speaker==='user'&&/со мной давай/iu.test(l.text)))
  const cfg=state.campaigns.find(c=>c.id===call?.campaignId)?.config
  assert.ok(call?.ended&&cfg)
  const focus=situationGuide(cfg).focus,history:Spoken[]=[],identity=new IntroState(),questions=new QuestionHistory()
  let prior='',repairs=0
  const seen=new Set<string>()
  for(const [i,l] of call.transcript.entries()){
    history.push(l)
    if(l.speaker==='assistant'){questions.confirm(l.text);identity.confirm(l.text);continue}
    const q=questions.lastHeard
    const plan=focus(l.text,q,prior,history,identity.disclosed,true)
    if(!plan||'localReply' in plan)continue
    prior=l.text
    const old:Spoken|undefined=call.transcript[i+1]
    if(old?.speaker!=='assistant')continue
    const reply:string|undefined=plan.guard?.(old.text)
    assert.ok(reply)
    assert.doesNotMatch(reply,/учту|интересует.*продаж/iu)
    if(/со мной давай/iu.test(l.text)){
      assert.equal(plan.move,'openingReply')
      assert.equal(questionTopic(reply),'offer')
      seen.add('recipient')
    }else if(/что интересно/iu.test(l.text)){
      assert.equal(questionTopic(reply),'volume')
      assert.deepEqual(cropIds(reply),[history.filter(h=>h.speaker==='user').flatMap(h=>cropIds(h.text))[0]])
      seen.add('choice')
    }else if(/тонн/iu.test(l.text)||/%/u.test(l.text)&&questionTopic(q)==='quality'){
      const source=tradeNumbers(l.text)[0]
      assert.ok(reply.endsWith('?')&&tradeNumbers(reply).some(n=>n.value===source.value&&n.unit===source.unit))
      seen.add(source.unit)
    }else if(/лям /iu.test(l.text)||/миллион/iu.test(q)||/ндс/iu.test(q)){
      assert.equal(plan.backup?.afterMs,0)
      assert.equal(plan.backup?.text,reply)
      assert.equal(tradeNumbers(reply).length,0)
      if(/лям /iu.test(l.text))assert.equal(colloquialRubles(l.text),1_200_000)
      assert.match(reply,/за тонну или за всю партию\?/iu)
      assert.doesNotMatch(reply,/рубл|ндс|тысяч|миллион|повторите|назовите/iu)
      repairs++
    }else if(questionTopic(q)==='place'){
      assert.equal(questionTopic(reply),'volume')
      assert.deepEqual(cropIds(reply),[history.filter(h=>h.speaker==='user').flatMap(h=>cropIds(h.text))[1]])
      seen.add('next')
    }
  }
  assert.equal(repairs,4)
  assert.deepEqual(seen,new Set(['recipient','choice','t','%','next']))

  // A separate seller explicitly stated the basis. Replay that actual
  // conversation with the current policy and guard its old division.
  const total=state.calls.find(c=>c.transcript.some(l=>l.speaker==='user'&&/лям двести/iu.test(l.text))&&
    c.transcript.some(l=>l.speaker==='user'&&/за весь объ[её]м/iu.test(l.text)))
  assert.ok(total?.ended)
  const guide=situationGuide(cfg).focus,heard=new QuestionHistory(),intro=new IntroState()
  const prefix:Spoken[]=[]
  const steps:string[]=[]
  prior=''
  for(const [i,l] of total.transcript.entries()){
    prefix.push(l)
    if(l.speaker==='assistant'){heard.confirm(l.text);intro.confirm(l.text);continue}
    const plan=guide(l.text,heard.lastHeard,prior,prefix,intro.disclosed,true)
    if(!plan||'localReply' in plan)continue
    prior=l.text
    if(!/лям двести|за весь объ[её]м/iu.test(l.text))continue
    const old:Spoken|undefined=total.transcript[i+1]
    assert.ok(old?.speaker==='assistant')
    const answer:string|undefined=plan.guard?.(old.text)
    assert.ok(answer&&plan.backup?.text===answer&&!tradeNumbers(answer).length)
    if(/лям двести/iu.test(l.text)){
      assert.equal(colloquialRubles(l.text),1_200_000)
      assert.match(answer,/за тонну или за всю партию\?/iu)
      steps.push('basis')
    }else{
      assert.equal(plan.move,'askTax')
      assert.match(answer,/ндс/iu)
      assert.doesNotMatch(answer,/тонн|цен[ау]|тысяч|миллион|рубл/iu)
      steps.push('tax')
    }
  }
  assert.deepEqual(steps,['basis','tax'])
})
test('Агроцентр · правила доступны проверенным версиям, произвольные инструкции изолированы',()=>{
  assert.equal(styleAvailable(config),true)
  for(const version of [2,3]){
    const old=new URL('../.runtime/giga-context/script-v'+version+'.txt',import.meta.url)
    if(!existsSync(old))continue
    const original=readFileSync(old,'utf8').trim()
    const saved={...config,instructions:original}
    assert.ok(styleAvailable(saved))
    for(const text of [yandexInstructions(saved),instructions(saved,undefined)]){
      assert.doesNotMatch(text,/Сначала сверь услышанную сумму|Сверяй ключевые цифры и условия вслух/u)
      assert.match(text,/Запиши ясную цену продавца сразу/u)
    }
    assert.equal(saved.instructions,original)
  }
  assert.equal(styleAvailable({...config,instructions:config.goal}),false)
})

if(existsSync(archive)){
  const lines:Spoken[]=JSON.parse(readFileSync(archive,'utf8'))
  // Each test starts with the actual on-air prefix. Optionally replace one
  // recorded response with its own backup to test the NEXT turn as well.
  function replay(replace?:number){
    const focus=situationGuide(config).focus
    const history:Spoken[]=[],identity=new IntroState(),questions=new QuestionHistory()
    const rows=[]
    let prior='',substitute=''
    for(const entry of lines){
      if(entry.speaker==='assistant'){
        const text=substitute||entry.text
        substitute=''
        history.push({...entry,text});questions.confirm(text);identity.confirm(text)
        continue
      }
      history.push(entry)
      const plan=focus(entry.text,questions.lastHeard,prior,history,identity.disclosed,true)
      assert.ok(plan?.move)
      if(!('localReply' in plan))prior=entry.text
      const backup=plan.backup
      if(backup){
        assert.ok(!plan.endAfterReply&&!plan.allowEnd)
        const candidate=supplierSpeech(backup.text,entry.text,'omni')
        assert.equal(plan.guard?.(candidate),backup.text)
        if(replace===rows.length+1)substitute=backup.text
      }
      rows.push(plan)
    }
    return rows
  }
  test('Архив Гласа · на трёх долгих ходах доступен вопрос по теме, сохраняется связь места и объёма',()=>{
    const plans=replay()
    for(const i of [5,6,19]){
      const plan=plans[i-1]
      assert.equal(plan.backup?.afterMs,800)
      assert.equal(plan.hesitate,true)
      assert.equal(plan.instructions.includes('По порядку узнай'),false)
      assert.ok(plan.instructions.includes(config.instructions.split('Как говорить\n')[1].split('\n')[0]))
    }
    assert.equal(questionTopic(plans[4].backup!.text),'place')
    assert.doesNotMatch(plans[4].instructions,/Выбери одну из названных партий/u)
    const next=replay(5)[5].backup
    assert.ok(next&&next.afterMs===800&&questionTopic(next.text)==='volume')
    assert.equal(questionTopic(plans[18].backup!.text),'quality')
  })
  test('Архив Гласа · единица, показатель и цена уточняются без присвоения неподтверждённых значений',()=>{
    const plans=replay()
    for(const i of [10,11,12,14,16,20,22]){
      const plan=plans[i-1]
      assert.equal(plan.backup?.afterMs,0)
      assert.ok(!plan.hesitate&&!plan.styleHint)
    }
    for(const i of [15,21,23,24]){
      const plan=plans[i-1]
      if(plan.backup){
        assert.equal(plan.backup.afterMs,800)
        assert.doesNotMatch(plan.backup.text,/\d|рубл|верно|повторите|подтверд/iu)
        assert.equal(/ндс/iu.test(plan.backup.text),plan.move==='askTax')
      }
      assert.equal(plan.move,i===15?'priceHeard':'askTax')
    }
    for(const i of [10,11,12])assert.doesNotMatch(plans[i-1].backup!.text,/процент|%|двадцать|пятнадцать/iu)
    const actual=lines.filter(line=>line.speaker==='assistant')[13]
    const checked=plans[12].guard?.(actual.text)
    assert.ok(checked&&checked.endsWith('?')&&!/ндс/iu.test(checked))
  })
}

if(process.env.GLAS_TEST_LOCAL_OFFERS==='1')test('Архив · после цены и при уточнении перезвона резерв продолжает именно текущую тему',async()=>{
  const state:import('../shared.ts').State=await (await fetch('http://127.0.0.1:4343/api/state',{redirect:'error'})).json()
  const call=state.calls.find(c=>c.gigaSpeechkit&&new Set(c.transcript.filter(l=>l.speaker==='user'&&l.source!=='local')
      .map(l=>l.text.match(/\d{1,2}:\d{2}/u)?.[0]).filter(Boolean)).size>=2)
  assert.ok(call)
  const cfg=state.campaigns.find(c=>c.id===call.campaignId)?.config
  assert.ok(cfg)
  const focus=situationGuide(cfg).focus,history:Spoken[]=[],identity=new IntroState(),questions=new QuestionHistory()
  const observed=new Set<string>()
  let prior=''
  for(const entry of call.transcript){
    history.push(entry)
    if(entry.speaker==='assistant'){questions.confirm(entry.text);identity.confirm(entry.text);continue}
    const plan=focus(entry.text,questions.lastHeard,prior,history,identity.disclosed,true)
    if(!plan||'localReply' in plan)continue
    prior=entry.text
    if(plan.move!=='priceHeard'&&plan.move!=='time')continue
    const backup=plan.backup
    assert.ok(backup&&backup.afterMs>0&&!plan.endAfterReply)
    const next=backup.text
    assert.equal(plan.guard?.(supplierSpeech(next,entry.text,'omni')),next)
    assert.doesNotMatch(next,/\d|рубл|ндс|верно|повторите|подтверд|перезвоню/iu)
    if(plan.move==='priceHeard'){
      assert.equal(questionTopic(next),'quality')
      observed.add('quality')
    }else if(!/\d/u.test(entry.text)){
      assert.match(next,/во сколько/iu)
      observed.add('clock')
    }else if(!observed.has('day')){
      assert.match(next,/день/iu)
      assert.doesNotMatch(next,/во сколько/iu)
      observed.add('day')
    }else{
      assert.match(next,/не звоним/iu)
      observed.add('outside')
    }
  }
  assert.deepEqual(observed,new Set(['quality','clock','day','outside']))
})

// Replay the recorded prefix at every turn. Do not feed the fallback into
// the following turn or turn the buyer's own words into seller evidence.
if(process.env.GLAS_TEST_LOCAL_OFFERS==='1')test('Архив · после ответа о замере, НДС и весе продолжаем выбранную партию и возвращаемся к оставшимся',async()=>{
  const state:import('../shared.ts').State=await (await fetch('http://127.0.0.1:4343/api/state',{redirect:'error'})).json()
  const call=state.calls.find(c=>c.gigaSpeechkit&&c.transcript.some(l=>l.speaker==='user'&&cropIds(l.text).length===3)&&
    c.transcript.some(l=>l.speaker==='user'&&/не измерял.*влажност/iu.test(l.text))&&
    c.transcript.some(l=>l.speaker==='user'&&/ндс.+включ/iu.test(l.text)))
  assert.ok(call?.ended)
  const cfg=state.campaigns.find(c=>c.id===call.campaignId)?.config
  assert.ok(cfg)
  const focus=situationGuide(cfg).focus
  const history:Spoken[]=[],identity=new IntroState(),questions=new QuestionHistory(),seen=new Set<string>()
  let prior='',offered:number[]=[]
  for(const [i,entry] of call.transcript.entries()){
    history.push(entry)
    if(entry.speaker==='assistant'){questions.confirm(entry.text);identity.confirm(entry.text);continue}
    const q=questions.lastHeard
    const plan=focus(entry.text,q,prior,history,identity.disclosed,true)
    if(!plan||'localReply' in plan)continue
    prior=entry.text
    if(cropIds(entry.text).length===3)offered=cropIds(entry.text)
    const old:Spoken|undefined=call.transcript[i+1]
    if(old?.speaker!=='assistant')continue
    let aspect=''
    if(/со мной обсудим/iu.test(entry.text))aspect='offer'
    else if(/десяточк/iu.test(entry.text)&&/класс/iu.test(q))aspect='indicator'
    else if(/не измерял.*влажност/iu.test(entry.text))aspect='price'
    else if(/рубл/iu.test(entry.text))aspect='tax'
    else if(/ндс.*включ/iu.test(entry.text))aspect='place'
    else if(/базы/iu.test(entry.text))aspect='volume'
    else if(/большего объем/iu.test(q)||/погрузк/iu.test(q)&&/^да[.! ]*$/iu.test(entry.text))aspect='next'
    else if(/тонн/iu.test(entry.text)&&questionTopic(q)==='volume'&&/чего/iu.test(old.text))aspect='mass'
    if(!aspect)continue
    const answer:string|undefined=plan.guard?.(old.text)
    assert.ok(answer&&answer.endsWith('?')&&answer.split('?').length===2&&answer.split(' ').length<=10,aspect)
    if(aspect==='indicator')assert.match(answer,/показатель/iu)
    else if(aspect==='next')assert.deepEqual(cropIds(answer),[offered[1]])
    else if(aspect==='mass')assert.match(answer,/тонн/iu)
    else assert.equal(questionTopic(answer),aspect)
    assert.doesNotMatch(answer,/укажите|измеряли|влажност|продажу зерна|поставки большего|чего\?/iu)
    seen.add(aspect)
  }
  for(const key of ['offer','indicator','price','tax','place','volume','next'])assert.ok(seen.has(key),key)
})

if(process.env.GLAS_TEST_LOCAL_OFFERS==='1')test('Архив · ответ о другом виде деятельности прекращает опрос',async()=>{
  const state:import('../shared.ts').State=await (await fetch('http://127.0.0.1:4343/api/state',{redirect:'error'})).json()
  const wrong=/нет хозяйства.*занимаемся/iu
  const c=state.calls.find(c=>c.gigaSpeechkit&&c.transcript.some(l=>l.speaker==='user'&&wrong.test(l.text)))
  assert.ok(c)
  const cfg=state.campaigns.find(x=>x.id===c.campaignId)?.config
  assert.ok(cfg)
  const focus=situationGuide(cfg).focus,history:Spoken[]=[],identity=new IntroState(),questions=new QuestionHistory()
  let prior=''
  for(const l of c.transcript){
    history.push(l)
    if(l.speaker==='assistant'){questions.confirm(l.text);identity.confirm(l.text);continue}
    const answer=focus(l.text,questions.lastHeard,prior,history,identity.disclosed,true)
    if(wrong.test(l.text)){
      assert.ok(answer&&'localReply' in answer&&answer.localReply&&!answer.localReply.includes('?'))
      assert.ok(answer.endAfterReply)
      return
    }
    if(answer&&!('localReply' in answer))prior=l.text
  }
  assert.fail('В записи не найден ответ о профиле предприятия')
})

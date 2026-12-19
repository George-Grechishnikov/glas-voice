import assert from 'node:assert/strict'
import test from 'node:test'
import {setImmediate as tick} from 'node:timers/promises'
import {ElevenOutput} from './eleven-output.ts'
import {IntroState,lastSpokenQuestion,QuestionHistory,repeatOpening} from './intro-state.ts'
import {readPhraseBank} from './omni.ts'
import {localOutput} from './omni-output.ts'
import {OmniTurnText} from './omni-turn.ts'
import {introduction,localVoiceStyle} from './local-profile.ts'

// Only non-personal robot wording from the archived 01:20 and 01:21 calls.
// No caller audio, contact details or negotiated terms are test fixtures.
const prefix=introduction+' Это автоматический звонок из «Агроцентр» по теме продаж.'
const first=introduction+' Я автоматический ИИ-оператор из отдела закупок «Агроцентр» и цель — уточнить условия продажи. Разговор записывается. Вам удобно говорить?'
const inquiry='Скажите, какое хозяйство вы представляете?'
const second='Спасибо. Это автоматический звонок из «Агроцентр». Разговор записывается. '+inquiry
const joined='Это автоматический звонок из «Агроцентр», разговор записывается.'
const department='Я из отдела закупок «Агроцентр».'
const warning='Разговор записывается.'
const notice=department+' '+warning+' С вами можно по зерну поговорить?'

test('Глас · просьба повторить целиком отличается от вопроса, запрета и слитых реплик',()=>{
  const repeat='Пожалуйста, повторите последнюю фразу.'
  assert.ok(repeatOpening(repeat))
  for(const other of ['Не звоните','Занят','Вы робот?',inquiry,'Ничего нет']){
    assert.ok(!repeatOpening(other))
    assert.ok(!repeatOpening(repeat+' '+other))
  }
})

test('Глас · повторный обрыв уведомления не отменяет запись перед вопросом и не повторяет имя',()=>{
  const memory=new IntroState()
  const offer='Что у вас есть на продажу?'
  memory.confirm(introduction)
  assert.equal(memory.remainingNotice(notice),notice)
  memory.filter(department,'',1)
  memory.confirm(department)
  memory.filter(warning,'',1) // cut before playback
  assert.ok(!memory.disclosed)
  assert.equal(memory.remainingNotice(notice),notice.slice(department.length+1))
  assert.equal(memory.filter(offer,'',2),offer)
  assert.deepEqual(memory.beforeTradeQuestion(offer,'Занят',notice),[])
  assert.deepEqual(memory.beforeTradeQuestion(offer,'Не звоните',notice),[])
  assert.deepEqual(memory.beforeTradeQuestion('Вам удобно говорить?','',notice),[])
  assert.deepEqual(memory.beforeTradeQuestion(offer,'',notice),[warning])
  assert.deepEqual(memory.beforeTradeQuestion(offer,'',notice),[])
  assert.ok(!memory.disclosed)
  memory.confirm(warning)
  assert.ok(memory.disclosed)
  assert.equal(memory.remainingNotice(notice),undefined)
  assert.deepEqual(memory.beforeTradeQuestion(offer,'',notice),[])
})

test('Глас · вопрос из звонка 01:34 не повторяется после двух пустых результатов распознавания',()=>{
  const history=new QuestionHistory()
  const question='Что у вас сейчас есть на продажу?'
  assert.equal(history.filter(question,'',false),question)
  history.confirm(question)
  assert.equal(history.filter(question,'',true),null)
  assert.equal(history.filter(question,'',true),null)
  assert.equal(history.removed,2)
  assert.equal(history.filter(inquiry,'',true),inquiry)
})

test('Глас · при запоздалой расшифровке третий одинаковый вопрос не проходит без просьбы повторить',()=>{
  const history=new QuestionHistory()
  const question='Что у вас сейчас есть на продажу?'
  history.confirm(question)
  history.confirm(question)
  assert.equal(history.filter(question,'',false),null)
  assert.equal(history.filter(question,'Пожалуйста, повторите последнюю фразу.',false),question)
  history.confirm(inquiry)
  assert.equal(history.filter(question,'',false),question)
})

test('Глас · после перебивания сохраняются только уже проигранные части вступления',()=>{
  const memory=new IntroState()
  assert.equal(memory.filter(introduction,'',0),introduction)
  assert.equal(memory.hasName,false)
  assert.equal(memory.filter(introduction,'',1),introduction)
  memory.confirm(prefix)
  assert.ok(memory.hasName)
  assert.equal(memory.filter(introduction,'',2),null)
  assert.equal(memory.filter(joined,'',2),'Разговор записывается.')
  memory.confirm('Разговор записывается.')
  assert.equal(memory.filter(joined,'',3),null)
  assert.equal(new IntroState().filter(introduction,'',0),introduction)
  assert.doesNotMatch(localVoiceStyle(false,true),/Меня зовут Глас/u)
})

test('Глас · повторное вступление не вытесняет вопрос, при уточнении доступен только сам вопрос',()=>{
  const memory=new IntroState()
  memory.confirm(first)
  assert.equal(lastSpokenQuestion(first),'Вам удобно говорить?')
  const spoken:string[]=[]
  const parser=new OmniTurnText(raw=>{
    const clean=memory.filter(raw,'',1)
    if(clean)spoken.push(clean)
  })
  for(const delta of second)parser.text({delta},false)
  parser.text({text:second},true)
  parser.complete()
  assert.deepEqual(spoken,[inquiry])
  assert.equal(memory.filter(first,'',2),null)
  assert.equal(memory.filter(inquiry,'',3),inquiry)
})

test('Глас · на прямой вопрос из скрипта можно снова сообщить, что звонит робот',()=>{
  const memory=new IntroState()
  memory.confirm(first)
  const role='Это автоматический звонок из «Агроцентр».'
  assert.equal(memory.filter(role,'Вы робот?',1),role)
  assert.equal(memory.filter(role,'Вы робот?',1),null)
  assert.equal(memory.filter(role,'',2),null)
})

test('Глас · целиком повторённое приветствие не озвучивается и не блокирует следующую реплику',async t=>{
  const memory=new IntroState()
  memory.confirm(prefix)
  const next='Что у вас есть на продажу?'
  const clip=readPhraseBank('mlx').get(next)
  if(!clip)return t.skip('Нет локальной озвучки вопроса из сценария')
  const rendered:string[]=[],finished:string[]=[],skipped:string[]=[],errors:string[]=[]
  let turn=0
  const queue=new ElevenOutput(localOutput({
    async render(phrase){rendered.push(phrase);return clip},
    cancelPending(){}
  },()=>{const id=++turn;return raw=>memory.filter(raw,'',id)}),{
    enqueue(){}, audio(){}, finish:(_id,_index,text)=>finished.push(text),
    omitted:id=>skipped.push(id),fail:e=>errors.push(e)
  })
  const event={item_id:'intro',response_id:'initial',content_index:0}
  for(const delta of introduction)queue.text({...event,delta},false)
  queue.text({...event,text:introduction},true)
  assert.deepEqual(skipped,[]) // the adapter has not committed its history yet
  queue.response({id:'initial',status:'completed',output:[
    {type:'message',role:'assistant',id:'intro',content:[{type:'output_text',text:introduction}]}
  ]})
  queue.text({item_id:'question',response_id:'next',content_index:0,text:next},true)
  await tick()
  assert.deepEqual(skipped,['intro'])
  assert.deepEqual(rendered,[next])
  assert.deepEqual(finished,[next])
  assert.deepEqual(errors,[])
})

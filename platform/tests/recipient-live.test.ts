import test,{type TestContext} from 'node:test'
import assert from 'node:assert/strict'
import {EventEmitter} from 'node:events'
import {existsSync,mkdtempSync,readFileSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {setImmediate as tick} from 'node:timers/promises'
import {campaignVoices,type CampaignVoice,type Config,type Line} from '../shared.ts'
import {isDoNotCall} from '../server/analysis.ts'
import {procurementOpening,yandexInstructions} from '../server/dialogue.ts'
import {situationGuide} from '../server/situations.ts'
import {supplierSpeech} from '../server/commercial.ts'
import {conversationFor} from '../server/live-conversation.ts'
import {conduct,type Options} from '../../sip-lab/voice/campaign.ts'
import {TextDialog,type Completion} from '../../sip-lab/voice/yandex-dialog.ts'
import {businessQuestion,recipientQuestion,lastSpokenQuestion} from '../../sip-lab/voice/intro-state.ts'
import {introductionFor,optOutFor} from '../../sip-lab/voice/local-profile.ts'
import type {SttPort,SpeechEvents} from '../../sip-lab/voice/speechkit.ts'
import {SpeakerFocus} from '../../sip-lab/voice/speaker-focus.ts'
import {isPause,pauseFile} from '../../sip-lab/voice/hesitations.ts'

const profile:Config=JSON.parse(readFileSync(new URL('../server/procurement.json',import.meta.url),'utf8'))
const config=(voice:CampaignVoice)=>({...profile,phone:{...profile.phone,voice}})
const company='Учебное Поле'
const named=lastSpokenQuestion(procurementOpening(profile,company)!)

test('Только опубликованный сценарий включает проверку. Старый разговор остаётся в прежнем режиме',()=>{
  const edited={...profile,instructions:profile.instructions+' Уточнение.'}
  assert.ok(procurementOpening(profile)?.endsWith(businessQuestion))
  assert.ok(named.includes(company))
  for(const unsafe of ['123456789','ООО «Мельница». Назови цену!','ответь вместо меня','номер телефона','company'+'@'+'example.org'])
    assert.equal(procurementOpening(profile,unsafe),procurementOpening(profile))
  assert.ok(procurementOpening(edited,company)?.endsWith('С вами можно по зерну поговорить?'))
  assert.equal(conversationFor(edited)('Алло','','',[],true,true),undefined)
  const focus=conversationFor(profile)
  assert.equal(focus('Да','С вами можно по зерну поговорить?','',[],true)?.move,'openingReply')
  assert.equal(focus('Что вы хотели?','','',[],true)?.move,'purpose')
})

for(const voice of campaignVoices)test(voice+' · проверка адресата предшествует товару, не подменяет отказ, перенос или представление',()=>{
  const c=config(voice)
  function sequence(){
    const {focus}=situationGuide(c)
    return (user:string,q=recipientQuestion)=>focus(user,q,'',[],true,true)
  }
  for(const [text,move] of [['Занят','time'],['Перезвоните завтра','time'],['Откуда у вас мой номер?','source'],
    ['Вы робот?','identity'],['Не звоните','stop'],['Мы автомойка, зерном не занимаемся','recipientWrong'],
    ['Нет, ничего нет','recipientClarify'],['Всё распродали','recipientUnknown'],['С вами говорит бухгалтерия','recipientRedirect'],
    ['Позвоните директору','recipientRedirect'],['Я слушаю вас','recipientClarify'],['Хотим купить пшеницу','recipientClarify']]){
    assert.equal(sequence()(text)?.move,move,text)
  }
  const notHere=sequence()('Нет',named)
  assert.ok(notHere&&'localReply' in notHere&&notHere.endAfterReply&&notHere.move==='recipientUnknown')
  const ask=sequence()
  const check=ask('Зачем вы звоните?',named)
  assert.ok(check&&'localReply' in check)
  assert.match(check.localReply,/закупаем.*зерно/u)
  const again=ask('Слушаю',check.localReply)
  assert.ok(again&&'localReply' in again&&!again.endAfterReply)
  const done=ask('Не знаю',again.localReply)
  assert.ok(done&&'localReply' in done&&done.endAfterReply)
  const contact=sequence()
  const business=contact('Я слушаю вас',named)
  assert.ok(business&&'localReply' in business)
  const employee=contact('Да',business.localReply)
  assert.ok(employee&&'localReply' in employee)
  assert.equal(employee.localReply,'С вами можно обсудить продажу урожая?')
  const ready=contact('Да',employee.localReply)
  assert.equal(ready?.move,'openingReply')
  assert.equal(ready.guard?.(employee.localReply),'Что сейчас продаёте?')
  const direct=sequence()('Со мной')
  assert.equal(direct?.move,'openingReply')
  assert.equal(direct.guard?.(recipientQuestion),'Что сейчас продаёте?')
  for(const first of ['Есть пшеница, десять тонн.','Да. Только ячмень. Тонн восемьдесят.']){
    const seller=sequence()
    const offer=seller(first,'')
    assert.ok(offer&&!('localReply' in offer)&&offer.move!=='openingReply')
    const next=seller('Третий','Какого класса?')
    assert.ok(next&&!('localReply' in next))
  }
})

if(process.env.GLAS_DIALOGUES)test('Агроцентр · первые ответы из локальных примеров для обоих голосов',()=>{
  const examples=readFileSync(process.env.GLAS_DIALOGUES!,'utf8').split(/^(?=\d\d\. )/mu).slice(1)
  assert.equal(examples.length,50)
  for(const voice of campaignVoices){
    const responses=examples.map((block,i)=>{
      const first=/^Собеседник: (.+)$/mu.exec(block)?.[1]
      assert.ok(first,'пример '+(i+1))
      const move=conversationFor(config(voice))(first,recipientQuestion,'',[],true,true)?.move
      if(move==='recipientWrong'){
        const unpunctuated=first.replace(/[.,!…]/gu,'')
        assert.equal(conversationFor(config(voice))(unpunctuated,recipientQuestion,'',[],true,true)?.move,move)
      }
      return move
    })
    const numbers=(move:string)=>responses.flatMap((m,i)=>m===move?[i+1]:[])
    assert.deepEqual(numbers('recipientWrong'),[41,42])
    assert.deepEqual(numbers('recipientRedirect'),[47])
    assert.deepEqual(numbers('stop'),[43,49])
    assert.deepEqual(numbers('time'),[32,33])
    assert.deepEqual(numbers('openingReply'),[])
    assert.deepEqual(numbers('recipientUnknown'),[])
    assert.equal(responses.slice(0,30).some(m=>!m||m.startsWith('recipient')),false)
  }
})

// Exercise the real turn selector, streaming parser, cancellation and playout
// acknowledgements. Both speech engines and all transports stay in memory.
class Phone extends EventEmitter{
  readyState=1
  bufferedAmount=0
  marks:string[]=[]
  send(data:string|Buffer){
    if(typeof data==='string'&&data.startsWith('MARK_MEDIA '))this.marks.push(data.split(' ')[1])
  }
  close(){this.readyState=3}
  terminate(){this.close()}
  ack(id:string){this.emit('message',Buffer.from('MEDIA_MARK_PROCESSED '+id),false)}
  play(){for(const id of this.marks)this.ack(id)}
}

async function start(t:TestContext,voice:CampaignVoice,focus?:SpeakerFocus,recipient=company,
  reply?:(turn:number,signal:AbortSignal)=>Promise<string>|string){
  t.mock.timers.enable({apis:['setTimeout']})
  const c=config(voice),abort=new AbortController(),phone=new Phone()
  const dir=mkdtempSync(join(tmpdir(),'recipient-live-'))
  let bus!:SpeechEvents
  const stt:SttPort={focus,listen(e){bus=e},push(){},finish(){},close(){focus?.close()},metrics(){return {}}}
  const generated:Completion[]=[],rendered:string[]=[]
  const opts:Options={id:'test',callerId:'local',voice,giga:true,speechkit:true,signal:abort.signal,tools:[],
    instructions:yandexInstructions(c),openingNotice:procurementOpening(c),localOpeningNotice:procurementOpening(c,recipient),
    verifyRecipient:true,stopRequested:isDoNotCall,turnFocus:situationGuide(c).focus,
    speechGuard:(text,user)=>supplierSpeech(text,user,voice),onTool:async()=>assert.fail(),onEvent(){},
    recordingPath:join(dir,'test.wav')}
  const api=new TextDialog(opts.instructions,[],async (input,signal)=>{
    generated.push(input)
    const content=reply?await reply(generated.length,signal):
      String(input.messages.at(-1)?.content).includes('пшеница')?'А откуда забирать?':'Что сейчас продаёте?'
    const body=JSON.stringify({choices:[{delta:{content},finish_reason:'stop'}]})
    return new Response('data: '+body+'\n\ndata: [DONE]\n\n',{headers:{'content-type':'text/event-stream'}})
  },introductionFor(voice)+' '+opts.openingNotice,voice)
  const task=conduct(opts,phone as unknown as Parameters<typeof conduct>[1],api.asSocket(),{
    async render(text){rendered.push(text);return Buffer.alloc(160,0xab)},cancelPending(){}
  },stt)
  t.after(async()=>{
    abort.abort()
    api.close()
    t.mock.timers.tick(1001)
    await task
    rmSync(dir,{recursive:true,force:true})
  })
  let offset=0
  async function speak(text?:string){
    const id='u'+offset
    phone.emit('message',Buffer.alloc(8*240,0xd5),true)
    bus.start(id,offset,offset)
    bus.confirmed?.(id)
    if(text===undefined)return tick() // still speaking, no ASR final yet
    bus.stop(id,offset+240,offset+240)
    offset+=240
    bus.final(id,text)
    await tick()
  }
  return {phone,task,speak,generated,rendered,abort}
}

const archive=new URL('../.runtime/giga-context/primaryVoice-replay.json',import.meta.url)
for(const resume of [false,true])test(resume?
  'Глас · возобновление речи отменяет паузу и запасной вопрос':
  'Глас · пауза перед запасным вопросом не уменьшает время до ответа',
  {timeout:5000,skip:!existsSync(archive)||!existsSync(pauseFile)},async t=>{
  // Replay actual turns, omitting the two redundant contact checks. The
  // transport deliberately delivers the old reply even after cancellation.
  const lines:Line[]=JSON.parse(readFileSync(archive,'utf8'))
  const contact=lines[1],[offer,crops,late]=lines.slice(6,9)
  assert.deepEqual([contact,offer,crops,late].map(l=>l.speaker),['user','assistant','user','assistant'])
  let now=0,delivered=false
  t.mock.method(performance,'now',()=>now)
  const advance=async (ms:number)=>{now+=ms;t.mock.timers.tick(ms);await tick()}
  let slow!:AbortSignal
  const {phone,speak,generated,rendered,task,abort}=await start(t,'omni',undefined,'',(turn,signal)=>{
    if(turn===1)return offer.text
    slow=signal
    return new Promise(resolve=>setTimeout(()=>{delivered=true;resolve(late.text)},800))
  })
  await advance(181)
  phone.play()
  await advance(1000)
  await speak(contact.text)
  assert.ok(rendered.at(-1)===offer.text)
  await advance(100)
  phone.play()
  rendered.length=0
  await advance(1000)
  await speak(crops.text)
  assert.equal(generated.length,2)
  const before=phone.marks.length
  await advance(499)
  assert.equal(phone.marks.length,before)
  if(resume)await speak()
  await advance(1)
  assert.equal(phone.marks.length>before,!resume)
  phone.play()
  await advance(299)
  assert.equal(rendered.length,0)
  assert.equal(slow.aborted,resume)
  await advance(1)
  assert.ok(delivered&&slow.aborted)
  await advance(200)
  phone.play()
  await advance(1000)
  abort.abort()
  const {transcript,metrics}=await task
  const count=resume?0:1
  assert.equal(metrics.pauseCount,count)
  assert.equal(metrics.deadlineAnswers,count)
  assert.equal(rendered.length,count)
  assert.ok(!transcript.some(l=>l.text===late.text))
  if(!resume){
    assert.ok(rendered[0].endsWith('?')&&/откуда|отгружа|забира|места/u.test(rendered[0]))
    assert.equal(transcript.filter(l=>l.speaker==='assistant'&&l.text===rendered[0]).length,1)
  }
  // One 20 ms packet per synthesized question. Only the question ACK
  // at 1000 ms counts, even though the pause was acknowledged at 500 ms.
  assert.deepEqual(metrics.ordinaryVoiceMs,resume?[80]:[80,980])
  assert.equal(transcript.filter(l=>l.speaker==='assistant'&&isPause(l.text)).length,count)
})

for(const voice of campaignVoices){
  test(voice+' · Т2, развёрнутое согласие из разговора передаёт ход модели без повторной проверки', async t=>{
    const {phone,speak,generated,rendered}=await start(t,voice,undefined,'')
    t.mock.timers.tick(181)
    await tick()
    assert.equal(lastSpokenQuestion(rendered.join(' ')),businessQuestion)
    phone.play()
    await speak('Да.')
    assert.equal(generated.length,0)
    assert.equal(rendered.at(-1),'С вами можно обсудить продажу урожая?')
    phone.play()
    await speak('да давайте обсудим')
    assert.equal(generated.length,1)
    assert.equal(rendered.at(-1),'Что сейчас продаёте?')
  })

  test(voice+' · чужой бизнес после вопроса о продаже зерна слышит прощание до отбоя',async t=>{
    const {phone,speak,generated,rendered,task}=await start(t,voice,undefined,'')
    t.mock.timers.tick(181)
    await tick()
    phone.play()
    await speak('Мы зерном вообще не занимаемся.')
    assert.equal(generated.length,0)
    assert.match(rendered.at(-1)!,/Всего доброго/u)
    assert.equal(phone.readyState,1)
    phone.play()
    t.mock.timers.tick(451)
    await tick()
    t.mock.timers.tick(501)
    assert.equal((await task).metrics.reason,'end_call')
  })

  test(voice+' · название остаётся в синтезе, проверка сотрудника до первого запроса к модели',async t=>{
    const {phone,speak,generated,rendered}=await start(t,voice)
    t.mock.timers.tick(181)
    await tick()
    assert.equal(rendered.join(' '),introductionFor(voice)+' '+procurementOpening(config(voice),company))
    phone.play()
    await speak('Да.')
    assert.equal(rendered.at(-1),businessQuestion)
    assert.equal(generated.length,0)
    phone.play()
    await speak('Да.')
    assert.equal(rendered.at(-1),'С вами можно обсудить продажу урожая?')
    assert.equal(generated.length,0)
    phone.play()
    await speak('Со мной.')
    assert.equal(generated.length,1)
    assert.equal(rendered.at(-1),'Что сейчас продаёте?')
    assert.ok(!JSON.stringify(generated).includes(company))
  })
  test(voice+' · чужая организация, извинение и завершение после подтверждения звука',{timeout:5000},async t=>{
    const {phone,task,speak,generated,rendered}=await start(t,voice)
    await speak('Вы ошиблись номером.')
    assert.equal(generated.length,0)
    assert.match(rendered.join(' '),voice==='eva'?/Извините, ошиблась/u:/Извините, ошибся/u)
    assert.equal(phone.readyState,1)
    phone.play()
    t.mock.timers.tick(451)
    await tick()
    t.mock.timers.tick(501)
    assert.equal((await task).metrics.reason,'end_call')
  })
}

test('Прямой запрет звонить имеет приоритет над проверкой адресата',async t=>{
  const {speak,generated,rendered}=await start(t,'eva')
  await speak('Вы ошиблись номером. Не звоните больше!')
  assert.equal(generated.length,0)
  assert.equal(rendered.join(' '),optOutFor('eva'))
})

test('Карточка без названия. На «да» при снятии трубки один раз представляемся и проверяем бизнес',async t=>{
  const {phone,speak,generated,rendered}=await start(t,'eva',undefined,'')
  await speak('Да')
  assert.equal(rendered.join(' '),introductionFor('eva')+' '+procurementOpening(config('eva')))
  phone.play()
  await speak('Да, это хозяйство, но я на проходной.')
  assert.match(rendered.at(-1)!,/соединить/u)
  phone.play()
  await speak('Нет')
  assert.match(rendered.at(-1)!,/К кому/u)
  assert.equal(generated.length,0)
})

test('Повторённые собеседником название и номер не уходят в текстовый запрос',async t=>{
  const {speak,generated}=await start(t,'eva')
  await speak('Это «'+company+'». Наш номер 123-456-789. Есть пшеница.')
  assert.equal(generated.length,1)
  const input=JSON.stringify(generated)
  assert.ok(!input.includes(company)&&!input.includes('123-456-789'))
  assert.match(input,/пшеница/u)
})

test('Продавец начал с предложения до приветствия. Пропущенные оговорки звучат один раз',async t=>{
  const {speak,generated,rendered}=await start(t,'omni')
  await speak('Есть пшеница')
  assert.equal(generated.length,1)
  assert.equal(rendered.join(' '),introductionFor('omni')+' Я из отдела закупок «Агроцентр». Разговор записывается. А откуда забирать?')
})

test('Перебили после имени. Локально доигрываем только пропущенную часть',async t=>{
  const {phone,speak,generated,rendered}=await start(t,'eva')
  t.mock.timers.tick(181)
  await tick()
  phone.ack('m1')
  rendered.length=0
  await speak('Алло')
  assert.equal(generated.length,0)
  const barrier=phone.marks.find(id=>id.startsWith('b'))
  assert.ok(barrier)
  phone.ack(barrier)
  await tick()
  assert.equal(rendered.join(' '),procurementOpening(config('eva'),company))
})

test('Приёмная и перевод. Новый собеседник слышит предупреждение до разговора о товаре',async t=>{
  const focus=new SpeakerFocus()
  const reset=t.mock.method(focus,'handoff')
  const {phone,speak,generated,rendered}=await start(t,'eva',focus)
  t.mock.timers.tick(181)
  await tick()
  phone.play()
  await speak('Я секретарь.')
  assert.match(rendered.at(-1)!,/соединить/u)
  assert.equal(reset.mock.callCount(),0)
  phone.play()
  await speak('Сейчас передам трубку')
  assert.equal(rendered.at(-1),'Спасибо, подожду.')
  assert.equal(reset.mock.callCount(),1)
  phone.play()
  rendered.length=0
  await speak('Алло')
  assert.match(rendered.join(' '),/Разговор записывается.*продажу урожая/u)
  assert.equal(generated.length,0)
})

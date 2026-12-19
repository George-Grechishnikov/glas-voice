import { strict as assert } from 'node:assert'
import { EventEmitter } from 'node:events'
import { existsSync,readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import test from 'node:test'
import { WebSocket } from 'ws'
import { OmniTurnText } from './omni-turn.ts'
import { linkOmni } from './omni-call.ts'
import { fixedPhrases, hello, introduction } from './local-profile.ts'

// Verbatim lines from the supplied Агроцентр script, pages 1–3. No new
// suppliers, campaigns or audio are created by these offline checks.
const first='Хорошо, я посчитаю.'
const second='А за эту пшеницу вам уже что-нибудь предлагали с места?'
const line=first+' '+second
const question='Пятнадцать тысяч рублей за тонну, верно?'
const answer=(text:string)=>[{type:'message',role:'assistant',content:[{type:'output_text',text}]}]
test('Локальный голос · готовые фразы из сценария сразу уходят на озвучку без повторов',()=>{
  for(const sentence of fixedPhrases.filter(x=>x!==hello)){
    const parts:string[]=[]
    const stream=new OmniTurnText(p=>parts.push(p))
    for(const delta of sentence)stream.text({delta},false)
    if(sentence.endsWith('?')||sentence.endsWith('.'))assert.deepEqual(parts,[sentence])
    stream.complete(answer(sentence))
    assert.deepEqual(parts,[sentence])
  }
  const parts:string[]=[]
  const stream=new OmniTurnText(p=>parts.push(p))
  stream.text({delta:introduction},false)
  assert.deepEqual(parts,[introduction])
  stream.text({delta:hello.slice(introduction.length)},false)
  stream.complete(answer(hello))
  assert.equal(parts.join(' '),hello)
})

test('Локальный голос · первая фраза уходит на синтез до done, слова и числа не дробятся',()=>{
  const parts:string[]=[]
  const stream=new OmniTurnText(s=>parts.push(s))
  for(const delta of first+' ')stream.text({delta},false)
  assert.deepEqual(parts,[])
  stream.text({delta:second[0]},false)
  assert.deepEqual(parts,[first])
  for(const delta of second.slice(1))stream.text({delta},false)
  assert.deepEqual(parts,[first,second])
  stream.text({text:line},true)
  stream.complete(answer(line))
  assert.deepEqual(parts,[first,second])
  for(const text of [
    question,'Вы робот?','Понял. Четырнадцать восемьсот — это с НДС или без?',
    'Если мы сами вывезем все четыреста тонн, сколько хотите за тонну с места?',
    'А если мы сами заберём со склада, сколько будет за тонну?',
    'Конечно. Когда вам лучше перезвонить?'
  ]){
    const output:string[]=[]
    const s=new OmniTurnText(phrase=>output.push(phrase))
    for(const delta of text.slice(0,-1))s.text({delta},false)
    assert.deepEqual(output,[])
    s.text({delta:text.at(-1)},false)
    assert.deepEqual(output,[text])
    s.complete(answer(text))
    assert.deepEqual(output,[text])
  }
})

test('Локальный голос · десятичные знаки и сокращение единицы не разрезают текст',()=>{
  // Source: latency specification, response latency and UI table.
  for(const text of [
    'Целевое время голосового ответа ≤ 1,5 с. Верхний порог P90 ≤ 2,0 с.',
    'Контакты без позиций продолжают отображаться, как «Рассвет» с датой 15.08, «Нива» со временем 18:30 и «Поле» без товара из примера PDF.'
  ]){
    const parts:string[]=[]
    const s=new OmniTurnText(phrase=>parts.push(phrase))
    for(const delta of text)s.text({delta},false)
    assert.deepEqual(parts,[])
    s.complete(answer(text))
    assert.deepEqual(parts,[text])
  }
})

test('Локальный голос · финал без дельт, частичная дельта, изменение уже переданной фразы',()=>{
  const parts:string[]=[]
  const s=new OmniTurnText(phrase=>parts.push(phrase))
  s.text({delta:question.slice(0,8)},false)
  s.complete(answer(question))
  assert.deepEqual(parts,[question])
  const final=new OmniTurnText(phrase=>parts.push(phrase))
  final.complete(answer(second))
  assert.deepEqual(parts,[question,second])
  const bad=new OmniTurnText(phrase=>parts.push(phrase))
  bad.text({delta:question},false)
  assert.throws(()=>bad.complete(answer(second)),/omni_text_changed/)
  assert.deepEqual(parts,[question,second,question])
})

// The playout tests replay bytes from an existing local OmniVoice sample.
// The frames exercise transport only, without an acoustic or voice model.
class Wire extends EventEmitter {
  readyState:number=WebSocket.OPEN
  bufferedAmount=0
  text:string[]=[]
  audio:Buffer[]=[]
  send(data:string|Buffer){
    if(typeof data==='string')this.text.push(data)
    else this.audio.push(Buffer.from(data))
  }
  close(){this.readyState=WebSocket.CLOSED}
  terminate(){this.close()}
  event(e:unknown){this.emit('message',Buffer.from(JSON.stringify(e)),false)}
  ack(id:string){this.emit('message',Buffer.from('MEDIA_MARK_PROCESSED '+id),false)}
  ws(){return this as unknown as WebSocket}
}
const fixture=resolve(import.meta.dirname,'../.runtime/omnivoice/response.alaw')
function harness(){
  const api=new Wire(),pbx=new Wire(),logs:string[]=[]
  const data=readFileSync(fixture)
  assert.ok(data.length>=640)
  const jobs:{text:string,current:()=>boolean,result:PromiseWithResolvers<Buffer>}[]=[]
  let cancels=0
  const synth={
    voice:'omni' as const,greeting:data,
    render(text:string,current:()=>boolean){
      const result=Promise.withResolvers<Buffer>()
      jobs.push({text,current,result})
      return result.promise
    },
    cancelPending(){cancels++},
    close(){}
  }
  linkOmni(pbx.ws(),api.ws(),synth,(e)=>logs.push(e))
  const begin=(turn:string)=>{
    api.event({type:'input_audio_buffer.speech_started'})
    api.event({type:'input_audio_buffer.speech_stopped'})
    api.event({type:'input_audio_buffer.committed'})
    api.event({type:'response.created',response:{id:'r'+turn,metadata:{turn}}})
  }
  const delta=(id:string,text:string)=>api.event({type:'response.output_text.delta',response_id:id,delta:text})
  const done=(id:string,text:string)=>api.event({type:'response.done',response:{id,status:'completed',output:answer(text)}})
  const history=()=>api.text.map(s=>JSON.parse(s)).filter(e=>e.type==='conversation.item.create').map(e=>e.item.content[0].text)
  begin('1')
  return {api,pbx,logs,jobs,begin,delta,done,history,cancels:()=>cancels,a:data.subarray(0,320),b:data.subarray(320,640)}
}

for(const mode of ['complete','interrupt','late-audio','late-error','late-ack'] as const){
  test('Локальный голос · марки АТС и смена реплики · '+mode,async t=>{
    if(!existsSync(fixture))return t.skip('Нет локальной пробы OmniVoice')
    const h=harness()
    const {api,pbx,jobs,history}=h
    t.after(()=>pbx.emit('close'))
    h.delta('r1',first+' А')
    assert.deepEqual(jobs.map(j=>j.text),[first])
    h.delta('r1',second.slice(1))
    assert.equal(jobs.length,1)
    jobs[0].result.resolve(h.a)
    await Promise.resolve()
    assert.deepEqual(Buffer.concat(pbx.audio),h.a)
    assert.deepEqual(jobs.map(j=>j.text),[first,second])
    assert.deepEqual(history(),[])
    pbx.ack('m1')
    assert.deepEqual(history(),[])
    if(mode==='late-ack'){
      api.event({type:'input_audio_buffer.speech_started'})
      pbx.ack('m2')
      pbx.ack('b3')
      assert.deepEqual(history(),[first])
      return
    }
    pbx.ack('m2')
    assert.deepEqual(history(),[first])
    if(mode==='complete'||mode==='interrupt'){
      api.event({type:'response.output_text.done',response_id:'r1',text:line})
      h.done('r1',line)
      jobs[1].result.resolve(h.b)
      await Promise.resolve()
      assert.deepEqual(Buffer.concat(pbx.audio),Buffer.concat([h.a,h.b]))
      assert.deepEqual(history(),[first])
      pbx.ack('m3')
      if(mode==='complete'){
        pbx.ack('m4')
        assert.deepEqual(history(),[first,second])
        assert.equal(h.logs.filter(e=>e==='audio_out').length,1)
        assert.equal(h.logs.filter(e=>e==='omni_first_ack').length,1)
      }else{
        api.event({type:'input_audio_buffer.speech_started'})
        assert.ok(pbx.text.includes('FLUSH_MEDIA'))
        pbx.ack('b5')
        pbx.ack('m4')
        assert.deepEqual(history(),[first])
      }
    }else{
      h.begin('2')
      assert.equal(h.cancels(),1)
      assert.equal(jobs[1].current(),false)
      h.delta('r1',line)
      h.done('r1',line)
      h.delta('r2',question)
      h.done('r2',question)
      if(mode==='late-audio')jobs[1].result.resolve(h.b)
      else jobs[1].result.reject(Error('cancelled'))
      await Promise.resolve()
      assert.equal(jobs.length,3)
      jobs[2].result.resolve(h.b)
      await Promise.resolve()
      assert.deepEqual(Buffer.concat(pbx.audio),Buffer.concat([h.a,h.b]))
      pbx.ack('m3')
      pbx.ack('m4')
      assert.deepEqual(history(),[first,question])
    }
    assert.equal(api.readyState,WebSocket.OPEN)
  })
}

test('Локальный голос · новый ответ ждёт очистки АТС, старая метка не дополняет контекст',async t=>{
  if(!existsSync(fixture))return t.skip('Нет локальной пробы OmniVoice')
  const h=harness()
  t.after(()=>h.pbx.emit('close'))
  h.delta('r1',second)
  h.jobs[0].result.resolve(h.a)
  await Promise.resolve()
  h.pbx.ack('m1')
  h.begin('2')
  h.done('r2',question)
  h.jobs[1].result.resolve(h.b)
  await Promise.resolve()
  assert.deepEqual(Buffer.concat(h.pbx.audio),h.a)
  h.pbx.ack('m2')
  h.pbx.ack('b3')
  assert.deepEqual(h.history(),[])
  assert.deepEqual(Buffer.concat(h.pbx.audio),Buffer.concat([h.a,h.b]))
  h.pbx.ack('m4')
  h.pbx.ack('m5')
  assert.deepEqual(h.history(),[question])
})

test('Локальный голос · первый кадр АТС и первый слышимый кадр учитываются отдельно',async t=>{
  if(!existsSync(fixture))return t.skip('Нет локальной пробы OmniVoice')
  const h=harness()
  t.after(()=>h.pbx.emit('close'))
  h.done('r1',second)
  const audio=readFileSync(fixture)
  h.jobs[0].result.resolve(audio)
  await Promise.resolve()
  assert.ok(h.logs.includes('audio_out'))
  assert.ok(!h.logs.includes('omni_first_sound'))
  for(let i=0;i<Math.ceil(audio.length/160);i++)h.pbx.ack('m'+(i+1))
  assert.equal(h.logs.filter(e=>e==='omni_first_ack').length,1)
  assert.equal(h.logs.filter(e=>e==='omni_first_sound').length,1)
  assert.ok(h.logs.indexOf('omni_first_ack')<h.logs.indexOf('omni_first_sound'))
  assert.ok(h.logs.indexOf('omni_first_sound')<h.logs.indexOf('omni_played'))
  assert.deepEqual(Buffer.concat(h.pbx.audio).subarray(0,audio.length),audio)
})

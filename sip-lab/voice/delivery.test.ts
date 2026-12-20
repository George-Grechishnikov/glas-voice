import { strict as assert } from 'node:assert'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, {type TestContext} from 'node:test'
import { setImmediate as tick } from 'node:timers/promises'
import { WebSocket } from 'ws'
import { conduct, type Options } from './campaign.ts'
import { archive, localCapture, replay } from './speechkit-bench.ts'
import { SpeechFrames, type SttPort, type SpeechEvents } from './speechkit.ts'
import { pcma } from './pcma.ts'
import { Playout } from './playout.ts'
import { type CampaignVoice } from './intro.ts'
import { type Synthesize } from './eleven-output.ts'
import { localOutput, PhrasePlayback } from './omni-output.ts'
import { readPhraseBank } from './omni.ts'
import { selectProfile } from './profiles.ts'
import { fixedPhrases, introduction, introductionFor,localVoices,localVoiceStyle } from './local-profile.ts'

// Quoted speech comes from the Агроцентр script, pp. 1–3. WebSockets and PBX
// events are in-process only. Never open SIP, credentials, ASR or the GPU.
const first='Понял вас. Больше беспокоить не будем.'
const last='До свидания!'
const complete=first+' '+last
const offer='Что у вас есть на продажу?'
const question='А что у вас есть на продажу?'
const voiceBank=readPhraseBank('mlx')
const audio=(text:string)=>{
  const pcm=voiceBank.get(text)
  assert.ok(pcm)
  return pcm
}
class Wire extends EventEmitter {
  readyState:number=WebSocket.OPEN
  bufferedAmount=0
  text:string[]=[]
  media:Buffer[]=[]
  send(data:string|Buffer){
    if(typeof data==='string')this.text.push(data)
    else this.media.push(Buffer.from(data))
  }
  close(){this.readyState=WebSocket.CLOSED}
  terminate(){this.close()}
  event(e:unknown){this.emit('message',Buffer.from(JSON.stringify(e)),false)}
  ack(id:string){this.emit('message',Buffer.from('MEDIA_MARK_PROCESSED '+id),false)}
  events(type:string){return this.text.map(s=>JSON.parse(s)).filter(e=>e.type===type)}
  ws(){return this as unknown as WebSocket}
}

test('АТС · подтверждение новой реплики не закрывает пропуск в конце предыдущей',t=>{
  if(!voiceBank.has(offer))return t.skip('Нужен локальный банк OmniVoice')
  const wire=new Wire(),problems:string[]=[],confirmed:string[]=[]
  const out=new Playout(wire.ws(),()=>{},reason=>problems.push(reason))
  t.after(()=>out.close())
  out.onConfirmed=id=>{confirmed.push(id)}
  const sample=audio(offer)
  out.push('first',0,sample.subarray(0,160))
  out.finish('first',0)
  out.push('next',0,sample.subarray(160,320))
  out.finish('next',0)
  assert.deepEqual(wire.text,['MARK_MEDIA m1','MARK_MEDIA m2'])
  out.control('MEDIA_MARK_PROCESSED m2')
  out.control('MEDIA_MARK_PROCESSED m1')
  assert.deepEqual(confirmed,[])
  assert.deepEqual(problems,['playout_mark_order'])
})

function start(t:TestContext,voice:CampaignVoice,synth?:Synthesize,lookup?:Promise<unknown>,stt?:SttPort,stopRequested?:(text:string)=>boolean,
  rules?:Pick<Options,'openingNotice'|'turnFocus'|'turnGuidance'|'stopRequested'>){
  t.mock.timers.enable({apis:['setTimeout']})
  const api=new Wire(),pbx=new Wire(),abort=new AbortController()
  const dir=mkdtempSync(join(tmpdir(),'glas-campaign-'))
  let actions=0
  const task=conduct({
    id:'',callerId:'robot',voice,speechkit:!!stt,instructions:'',signal:abort.signal,recordingPath:join(dir,'ack.wav'),
    tools:rules?[]:[{name:'search_kb',parameters:{},description:''}],yandexOnly:!!stopRequested,stopRequested,...rules,
    onEvent(){},onTool:async()=>{actions++;return lookup}
  },pbx.ws(),api.ws(),synth,stt)
  const end=()=>{
    abort.abort()
    api.emit('close')
    return task
  }
  t.after(async()=>{await end();rmSync(dir,{recursive:true,force:true})})
  function speak(item_id:string){
    api.event({type:'input_audio_buffer.speech_started',item_id,audio_start_ms:0})
    api.event({type:'input_audio_buffer.speech_stopped',item_id,audio_end_ms:0})
  }
  const created=(id:string,metadata?:Record<string,string>)=>api.event({type:'response.created',response:{id,metadata}})
  const done=(id:string,text:string)=>api.event({type:'response.done',response:{id,status:'completed',output:[
    {type:'message',role:'assistant',id:'part_'+id,content:[{type:'output_text',text}]}]}})
  const search=(id:string)=>api.event({type:'response.done',response:{id,status:'completed',output:[
    {type:'function_call',name:'search_kb',call_id:id,arguments:JSON.stringify({query:'А что именно вы покупаете?'})}]}})
  return {api,pbx,end,speak,created,done,search,actions:()=>actions}
}

test('В инструкции голоса нет списка вопросов из аудиокэша',()=>{
  for(const text of [localVoiceStyle(true),localVoiceStyle(false),selectProfile('omni','').session.instructions]){
    assert.ok(!fixedPhrases.some(phrase=>text.includes(phrase)))
    assert.match(text,/Меня зовут Глас/)
  }
})
test('Совпадение по смыслу не подменяет текст аудиофайлом',async t=>{
  if(!voiceBank.size)return t.skip('Нужен локальный банк OmniVoice')
  assert.ok(voiceBank.has(offer))
  assert.equal(voiceBank.has(question),false)
  const asked:string[]=[]
  const pending=Promise.withResolvers<Buffer>()
  const stream=localOutput({async render(phrase){asked.push(phrase);return voiceBank.get(phrase)??pending.promise},
    cancelPending(){pending.resolve(Buffer.alloc(0))}})({audio:()=>assert.fail(),done:()=>assert.fail(),error:()=>assert.fail()})
  stream.write(question)
  stream.finish()
  await tick()
  assert.deepEqual(asked,[question])
  stream.cancel()
})

for(const voice of localVoices){
  test('Позднее приветствие не перебивает текущую тему и не запускает действие · '+voice,async t=>{
    const rendered:string[]=[]
    const {api,pbx,speak,created,done,search,actions}=start(t,voice,()=>({
      write:part=>rendered.push(part),finish(){},cancel(){}
    }))
    t.mock.timers.tick(351)
    const greeting=api.events('response.create')[0].response
    assert.equal(greeting.metadata.purpose,'opening')
    assert.ok(greeting.instructions.includes(introductionFor(voice)))
    assert.match(greeting.instructions,/предупреди о записи/)
    speak('new')
    created('valid')
    created('greeting',greeting.metadata)
    assert.deepEqual(api.events('response.cancel').map(e=>e.response_id),['greeting'])
    api.event({type:'response.output_text.delta',response_id:'greeting',item_id:'old',content_index:0,delta:offer})
    if(voiceBank.size)api.event({type:'response.output_audio.delta',response_id:'greeting',item_id:'old',content_index:0,
      delta:audio(offer).toString('base64')})
    search('greeting')
    assert.equal(actions(),0)
    assert.equal(pbx.media.length,0)
    assert.deepEqual(rendered,[])
    done('valid',complete)
    assert.deepEqual(rendered,[complete])
  })
}

test('Связка не запускается после завершения поиска, устаревший результат не возвращает разговор назад',async t=>{
  const result=Promise.withResolvers<null>()
  const rendered:string[]=[]
  const {api,speak,created,done,search}=start(t,'omni',()=>({
    write:part=>rendered.push(part),finish(){},cancel(){}
  }),result.promise)
  speak('original')
  created('search')
  search('search')
  t.mock.timers.tick(999)
  assert.equal(api.events('response.create').length,0)
  t.mock.timers.tick(1)
  const aside=api.events('response.create')[0].response
  assert.equal(aside.metadata.purpose,'tool_wait')
  result.resolve(null)
  await tick()
  created('late_aside',aside.metadata)
  const next=api.events('response.create')[1].response
  assert.equal(next.metadata.purpose,'tool_followup')
  speak('new')
  created('new')
  created('obsolete',next.metadata)
  done('obsolete',offer)
  done('new',complete)
  assert.deepEqual(api.events('response.cancel').map(e=>e.response_id),['late_aside','obsolete'])
  assert.deepEqual(rendered,[complete])
})

test('Результат пришёл во время синтеза связки. Поздний звук отменённого ожидания отброшен',async t=>{
  if(!voiceBank.size)return t.skip('Нужен локальный банк OmniVoice')
  const result=Promise.withResolvers<null>()
  const hooks:Parameters<Synthesize>[0][]=[]
  let cancelled=0
  const {api,pbx,speak,created,done,search}=start(t,'omni',h=>{
    hooks.push(h)
    return {write(){},finish(){},cancel(){cancelled++}}
  },result.promise)
  speak('original')
  created('search')
  search('search')
  t.mock.timers.tick(1000)
  const aside=api.events('response.create')[0].response
  created('wait',aside.metadata)
  const filler='Секунду, уточню информацию.'
  done('wait',filler)
  assert.equal(hooks.length,1)
  result.resolve(null)
  await tick()
  assert.equal(cancelled,1)
  assert.equal(api.events('response.create')[1].response.metadata.purpose,'tool_followup')
  hooks[0].audio(audio(filler))
  hooks[0].done()
  assert.equal(pbx.media.length,0)
})

test('Оборванный ответ OmniVoice сохраняет только фразу с полной цепочкой подтверждений АТС',async t=>{
  if(!voiceBank.size)return t.skip('Нужен локальный банк OmniVoice')
  const {api,pbx,speak,created,done,end}=start(t,'omni',localOutput({
    async render(phrase){return audio(phrase)},cancelPending(){}
  }))
  created('end')
  done('end',complete)
  await tick()
  const n=Math.ceil(audio(first).length/160)+1
  assert.ok(n*160<audio(first).length+audio(last).length)
  for(let i=1;i<=n;i++)pbx.ack('m'+i)
  const heard=Buffer.concat(pbx.media).subarray(0,n*160)
  assert.deepEqual(heard,Buffer.concat([audio(first),audio(last)]).subarray(0,n*160))
  speak('cut')
  const barrier=pbx.text.find(x=>x.startsWith('MARK_MEDIA b'))
  assert.ok(barrier)
  pbx.ack(barrier.split(' ')[1])
  await tick()
  assert.equal(api.events('conversation.item.delete').length,1)
  const result=await end()
  assert.deepEqual(result.transcript.map(l=>l.text),[first])
  assert.equal(result.metrics.interruptedAssistantLines,1)
})

test('Граница фразы внутри одного пакета учитывается только после его подтверждения',()=>{
  const playback=new PhrasePlayback()
  const played:[string,number][]=[]
  const accept=(p:string,end:number)=>played.push([p,end])
  playback.add('part',first,240)
  playback.add('part',last,240)
  playback.confirm('part',160,20,accept)
  assert.deepEqual(played,[])
  playback.confirm('part',160,40,accept)
  assert.deepEqual(played,[[first,30]])
  playback.clear('part')
  playback.confirm('part',160,60,accept)
  assert.deepEqual(played,[[first,30]])
})

const recorded=archive()
test('АТС · тишина для буфера телефона не меняет отметки речи и уступает следующей фразе',async t=>{
  if(!recorded)return t.skip('Нужны локальные дорожки и сохранённая проба')
  t.mock.timers.enable({apis:['setTimeout']})
  const wire=new Wire(),confirmed:Buffer[]=[],played:string[]=[]
  const out=new Playout(wire.ws(),()=>{},reason=>assert.fail(reason))
  t.after(()=>out.close())
  out.onConfirmed=(_id,data)=>confirmed.push(data)
  out.onPlayed=id=>{played.push(id);out.drainReceiver()}
  const start=recorded.finals[0].words[0].ms*8
  const send=(i:number)=>{
    const frame=recorded.audio.subarray(start+i*160,start+(i+1)*160)
    assert.equal(frame.length,160)
    out.push(String(i),0,frame)
    out.finish(String(i),0)
    assert.deepEqual(wire.media.at(-1),frame)
    out.control('MEDIA_MARK_PROCESSED m'+(i+1))
  }
  send(0)
  for(let i=1;i<=8;i++){
    t.mock.timers.tick(20)
    assert.equal(wire.media.length,i+1)
    assert.ok(wire.media[i].every(b=>b===0xd5))
  }
  t.mock.timers.tick(500)
  assert.equal(wire.media.length,9)
  assert.equal(out.playing,false)
  assert.equal(confirmed.length,1)
  assert.deepEqual(played,['0'])
  send(1)
  t.mock.timers.tick(20)
  send(2)
  t.mock.timers.tick(20)
  assert.equal(wire.media.length,13)
  assert.deepEqual(await out.interrupt(),[])
  t.mock.timers.tick(500)
  assert.equal(wire.media.length,13)
  send(3)
  out.close()
  t.mock.timers.tick(500)
  assert.equal(wire.media.length,14)
  assert.equal(confirmed.length,4)
  assert.equal(wire.text.length,4)
  assert.deepEqual(played,['0','1','2','3'])
})

test('SpeechKit · реальная запись проходит локальный фильтр и разбиение без потери отсчётов',t=>{
  if(!recorded)return t.skip('Нужны локальные дорожки и сохранённая проба')
  const result=replay(recorded)
  assert.ok(result.packets>0&&result.matched>0&&result.turns>0)
  assert.ok(result.matched<=result.observed)
})

test('SpeechKit · границы пакетов и неполный хвост сохраняют все отсчёты и порядок',t=>{
  if(!recorded)return t.skip('Нужна запись')
  const bytes:Buffer[]=[]
  const a=recorded.finals[0]
  const clip=recorded.audio.subarray(8*a.words[0].ms,8*a.endMs+3)
  let ended=false,boundaries=0
  const frames=new SpeechFrames(event=>{
    assert.equal(ended,false)
    if('audio' in event)bytes.push(Buffer.from(event.audio,'base64'))
    else if('eou' in event)assert.equal(event.eou,++boundaries)
    else ended=true
  },{start(){},stop(_id,end){assert.equal(end,Buffer.concat(bytes).length/16)}})
  for(let i=0;i<clip.length;i+=137)frames.push(clip.subarray(i,i+137))
  frames.finish()
  const raw=Buffer.concat(bytes)
  assert.ok(ended&&boundaries>0)
  assert.equal(raw.length,clip.length*2)
  assert.ok(clip.every((b,i)=>raw.readInt16LE(2*i)===pcma[b]))
})

function capture(){
  let events!:SpeechEvents
  const chunks:Buffer[]=[]
  const stt:SttPort={listen(e){events=e},push(b){chunks.push(b)},finish(){},close(){},metrics(){return {}}}
  return {stt,chunks,get bus(){return events}}
}

for(const route of ['hybrid','yandex'])test('SpeechKit · последняя реплика переживает закрытие диалога · '+route,async t=>{
  if(!recorded)return t.skip('Нужна локальная запись')
  const f=capture(),[a]=recorded.finals
  let closed=false
  f.stt.close=()=>{closed=true}
  const {api,pbx,end}=start(t,'omni',()=>({write(){},finish(){},cancel(){}}),undefined,f.stt,
    route==='yandex'?()=>false:undefined)
  const offset=a.words[0].ms
  pbx.emit('message',recorded.audio.subarray(8*offset,8*a.endMs),true)
  f.bus.start('a',0,0)
  f.bus.stop('a',a.endMs-offset,a.endMs-offset)
  api.emit('close')
  await tick()
  assert.equal(closed,false)
  f.bus.final('a',a.text)
  const {transcript}=await end()
  assert.deepEqual(transcript.map(l=>l.text),[a.text])
  assert.equal(closed,true)
  assert.equal(api.events('response.create').length,0)
})

test('SpeechKit · при пакетной доставке перебивание отсчитывается от получения звука до подтверждения АТС',async t=>{
  if(!recorded||!voiceBank.size)return t.skip('Нужны запись и локальный банк OmniVoice')
  const f=capture(),[a]=recorded.finals
  let now=0
  t.mock.method(performance,'now',()=>now)
  const {api,pbx,created,done,end}=start(t,'omni',localOutput({
    async render(phrase){return audio(phrase)},cancelPending(){}
  }),undefined,f.stt)
  t.mock.timers.tick(351)
  created('opening',api.events('response.create')[0].response.metadata)
  done('opening',offer)
  await tick()
  pbx.ack('m1')
  // Replay up to the first word as one burst. Its media timestamp is
  // ahead of the monotonic clock. The following packet has a later arrival.
  const onset=a.words[0].ms
  assert.ok(onset>0)
  pbx.emit('message',recorded.audio.subarray(0,onset*8+160),true)
  now+=20
  pbx.emit('message',recorded.audio.subarray(onset*8+160,onset*8+320),true)
  f.bus.start('a',Math.max(0,onset-120),onset)
  assert.ok(!pbx.text.some(x=>x.startsWith('MARK_MEDIA b')))
  f.bus.confirmed?.('a')
  const barrier=pbx.text.find(x=>x.startsWith('MARK_MEDIA b'))
  assert.ok(barrier)
  now+=20
  pbx.ack(barrier.split(' ')[1])
  await tick()
  const {metrics}=await end()
  assert.deepEqual(metrics.flushTimesMs,[20])
  assert.deepEqual(metrics.bargeClearMs,[40])
})

test('SpeechKit · в модель уходит только итоговый текст, продолжающаяся речь отменяет голос',async t=>{
  if(!recorded)return t.skip('Нужна локальная запись')
  const f=capture(),[a,b,c]=recorded.finals
  const {api,pbx,created,done,end}=start(t,'omni',()=>({write(){},finish(){},cancel(){}}),undefined,f.stt)
  const offset=a.words[0].ms
  pbx.emit('message',recorded.audio.subarray(8*offset,8*c.endMs),true)
  assert.ok(f.chunks.length)
  f.bus.start('a',0,0)
  f.bus.confirmed?.('a')
  f.bus.stop('a',a.endMs-offset,a.endMs-offset)
  f.bus.start('b',b.words[0].ms-offset,b.words[0].ms-offset)
  f.bus.confirmed?.('b')
  f.bus.final('a',a.text)
  assert.equal(api.text.length,0)
  f.bus.stop('b',b.endMs-offset,b.endMs-offset)
  f.bus.final('b',b.text)
  const msg=api.events('conversation.item.create')
  assert.equal(msg.length,1)
  assert.deepEqual(msg[0].item.content,[{type:'input_text',text:a.text+' '+b.text}])
  const req=api.events('response.create')
  assert.equal(req.length,1)
  assert.equal(req[0].response.metadata.purpose,'caller')
  created('reply',req[0].response.metadata)
  f.bus.start('c',c.words[0].ms-offset,c.words[0].ms-offset)
  assert.equal(api.events('response.cancel').length,0)
  f.bus.confirmed?.('c')
  assert.equal(api.events('response.cancel')[0].response_id,'reply')
  done('reply',question)
  f.bus.stop('c',c.endMs-offset,c.endMs-offset)
  f.bus.final('c','')
  const ask=api.events('response.create').at(-1).response
  assert.equal(ask.metadata.purpose,'clarify')
  assert.equal(ask.tool_choice,'none')
  assert.equal(api.events('conversation.item.create').length,1)
  assert.equal(pbx.media.length,0)
  const result=await end()
  assert.deepEqual(result.transcript.map(l=>l.text),[a.text,b.text])
  assert.ok(!api.text.some(s=>s.includes('input_audio_buffer')))
})
test('SpeechKit · всплеск при вступлении реального звонка не отменяет ожидающий ответ',async t=>{
  const track=localCapture(72146)
  if(!track)return t.skip('Нет локальной записи')
  const f=capture()
  const {api,pbx,created,end}=start(t,'omni',()=>({write(){},finish(){},cancel(){}}),undefined,f.stt)
  t.mock.timers.tick(351)
  created('opening',api.events('response.create')[0].response.metadata)
  // Run the first utterance through the same phone gate, before the next
  // observed onset. The actual first SpeechKit final contained no words.
  const segment=track.audio.subarray(0,track.clock.findIndex(ms=>ms>=1943))
  const frames=new SpeechFrames(m=>{if('eou' in m)f.bus.final('stt_'+m.eou,'')},f.bus)
  f.stt.push=b=>frames.push(b)
  for(let i=0;i<segment.length;i+=160)pbx.emit('message',segment.subarray(i,i+160),true)
  frames.finish()
  assert.equal(api.events('response.cancel').length,0)
  assert.equal(api.events('response.create').length,1)
  assert.equal((await end()).metrics.weakEmpty,1)
})
test('SpeechKit · тихая речь учитывается по финалу',async t=>{
  if(!recorded)return t.skip('Нужны запись и метки распознавания')
  const f=capture(),[,b]=recorded.finals
  const {api,pbx,created,done,end}=start(t,'omni',()=>({write(){},finish(){},cancel(){}}),undefined,f.stt)
  t.mock.timers.tick(351)
  created('opening',api.events('response.create')[0].response.metadata)
  pbx.emit('message',recorded.audio.subarray(0,b.endMs*8),true)
  f.bus.start('words',b.words[0].ms,b.words[0].ms)
  f.bus.stop('words',b.endMs,b.endMs)
  assert.equal(api.events('response.cancel').length,0)
  f.bus.final('words',b.text)
  assert.deepEqual(api.events('response.cancel').map(e=>e.response_id),['opening'])
  done('opening',introduction)
  assert.equal(api.events('response.create').at(-1).response.metadata.purpose,'caller')
  assert.deepEqual(api.events('conversation.item.create')[0].item.content,[{type:'input_text',text:b.text}])
  const result=await end()
  assert.equal(result.metrics.weakWords,1)
  assert.deepEqual(result.transcript.map(l=>l.text),[b.text])
})
test('SpeechKit · позднее приветствие не блокирует финал собеседника и не озвучивается',async t=>{
  if(!recorded)return t.skip('Нужна локальная запись')
  const f=capture(),[a]=recorded.finals
  const {api,pbx,created,done}=start(t,'omni',()=>({write(){},finish(){},cancel(){}}),undefined,f.stt)
  t.mock.timers.tick(351)
  const greeting=api.events('response.create')[0].response
  const duration=a.endMs-a.words[0].ms
  pbx.emit('message',recorded.audio.subarray(a.words[0].ms*8,a.endMs*8),true)
  f.bus.start('a',0,0)
  f.bus.stop('a',duration,duration)
  f.bus.final('a',a.text)
  created('stale',greeting.metadata)
  assert.equal(api.events('response.cancel')[0].response_id,'stale')
  assert.equal(api.events('response.create').length,1)
  done('stale',introduction)
  assert.deepEqual(api.events('response.create').map(e=>e.response.metadata.purpose),['opening','caller'])
  assert.equal(pbx.media.length,0)
})

test('Тихий ответ на границе таймера тишины дожидается расшифровки',async t=>{
  if(!recorded)return t.skip('Нужны запись и метки распознавания')
  const [a]=recorded.finals,f=capture()
  const {api,pbx,created}=start(t,'omni',()=>({write(){},finish(){},cancel(){}}),undefined,f.stt)
  t.mock.timers.tick(351)
  created('opening',api.events('response.create')[0].response.metadata)
  pbx.emit('message',recorded.audio.subarray(0,a.endMs*8),true)
  f.bus.start('words',a.words[0].ms,a.words[0].ms)
  t.mock.timers.tick(10_000-351)
  assert.ok(!pbx.text.includes('HANGUP'))
  f.bus.stop('words',a.endMs,a.endMs)
  f.bus.final('words',a.text)
  t.mock.timers.tick(2001)
  assert.ok(!pbx.text.includes('HANGUP'))
  assert.deepEqual(api.events('conversation.item.create')[0].item.content,[{type:'input_text',text:a.text}])
})

test('Тихое перебивание · старый ответ уходит с АТС до запуска следующего',async t=>{
  if(!recorded||!voiceBank.size)return t.skip('Нужны запись и банк голоса')
  const f=capture(),[a]=recorded.finals
  const {api,pbx,created,done}=start(t,'omni',localOutput({
    async render(phrase){return audio(phrase)},cancelPending(){}
  }),undefined,f.stt)
  t.mock.timers.tick(351)
  created('opening',api.events('response.create')[0].response.metadata)
  done('opening',introduction)
  await tick()
  pbx.ack('m1')
  pbx.emit('message',recorded.audio.subarray(0,a.endMs*8),true)
  f.bus.start('words',a.words[0].ms,a.words[0].ms)
  f.bus.stop('words',a.endMs,a.endMs)
  assert.ok(!pbx.text.includes('FLUSH_MEDIA'))
  f.bus.final('words',a.text)
  const barrier=pbx.text.find(x=>x.startsWith('MARK_MEDIA b'))
  assert.ok(barrier)
  assert.equal(api.events('response.create').length,1)
  pbx.ack(barrier.split(' ')[1])
  await tick()
  assert.equal(api.events('response.create').at(-1).response.metadata.purpose,'caller')
})

test('Агроцентр · после запрета звонить следующий звук не вызывает переспрос',async t=>{
  if(!recorded)return t.skip('Нужна запись')
  const f=capture(),[a,b]=recorded.finals
  const {api,pbx,created}=start(t,'omni',()=>({write(){},finish(){},cancel(){}}),undefined,f.stt,text=>text==='Не звоните')
  pbx.emit('message',recorded.audio.subarray(0,b.endMs*8),true)
  f.bus.start('ban',a.words[0].ms,a.words[0].ms)
  f.bus.stop('ban',a.endMs,a.endMs)
  f.bus.final('ban','Не звоните')
  const request=api.events('response.create')[0].response.metadata
  assert.equal(request.purpose,'opt_out')
  created('farewell',request)
  f.bus.start('later',b.words[0].ms,b.words[0].ms)
  f.bus.confirmed?.('later')
  f.bus.stop('later',b.endMs,b.endMs)
  f.bus.final('later','')
  assert.equal(api.events('response.create').length,1)
  assert.equal(api.events('response.cancel').length,0)
})

// No API or SIP. Use an archived SpeechKit final and the real introduction
// clip to exercise local playout and the Realtime wire contract.
for(const cut of [false,true])test('Гибрид · локальное приветствие '+(cut?'прервано':'подтверждено')+' и короткий контекст Realtime',async t=>{
  if(!recorded||!voiceBank.has(introduction))return t.skip('Нужны запись и готовое приветствие')
  const f=capture(),[a]=recorded.finals
  const notice='Я из отдела закупок «Агроцентр». Разговор записывается. С вами можно по зерну поговорить?'
  const opening=introduction+' '+notice
  const {api,pbx,end}=start(t,'omni',hooks=>{
    let text=''
    return {write(s){text+=s},finish(){
      assert.equal(text,opening)
      // One recorded frame is sufficient to check the ACK boundary.
      hooks.audio(audio(introduction).subarray(0,160),text)
      hooks.done()
    },cancel(){}}
  },undefined,f.stt,undefined,{openingNotice:notice,
    turnFocus:(_words,_q,_prev,_history,disclosed)=>{
      assert.equal(disclosed,!cut)
      return {move:'recoverList',instructions:question,brief:offer,briefOnly:true}
    }})
  t.mock.timers.tick(181)
  assert.equal(pbx.media.length,1)
  assert.equal(api.events('response.create').length,0)
  assert.equal(api.events('conversation.item.create').length,0)
  if(!cut)pbx.ack('m1')
  pbx.emit('message',recorded.audio.subarray(0,a.endMs*8),true)
  f.bus.start('words',a.words[0].ms,a.words[0].ms)
  f.bus.confirmed?.('words')
  if(cut){
    const barrier=pbx.text.find(x=>x.startsWith('MARK_MEDIA b'))
    assert.ok(barrier)
    pbx.ack(barrier.split(' ')[1])
    await tick()
  }
  f.bus.stop('words',a.endMs,a.endMs)
  f.bus.final('words',a.text)
  await tick()
  const items=api.events('conversation.item.create').map(e=>e.item)
  assert.deepEqual(items.map(i=>i.content[0].text),cut?[a.text]:[opening,a.text])
  assert.equal(api.events('conversation.item.delete').length,0)
  assert.equal(api.events('response.cancel').length,0)
  const requests=api.events('response.create')
  assert.equal(requests.length,1)
  const r=requests[0].response
  assert.deepEqual(Object.keys(r).sort(),['input','instructions','metadata','tool_choice'])
  assert.deepEqual(r.input,[{type:'message',role:'user',content:[{type:'input_text',text:offer}]}])
  assert.equal(r.tool_choice,'none')
  assert.ok(!api.text.some(s=>s.includes('input_audio_buffer')))
  await end()
})

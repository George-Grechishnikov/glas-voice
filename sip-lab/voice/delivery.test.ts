import { strict as assert } from 'node:assert'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, {type TestContext} from 'node:test'
import { setImmediate as tick } from 'node:timers/promises'
import { WebSocket } from 'ws'
import { conduct } from './campaign.ts'
import { type SttPort } from './speechkit.ts'
import { type CampaignVoice } from './intro.ts'
import { type Synthesize } from './eleven-output.ts'
import { localOutput, PhrasePlayback } from './omni-output.ts'
import { readPhraseBank } from './omni.ts'
import { selectProfile } from './profiles.ts'
import { fixedPhrases, introduction, localVoiceStyle } from './local-profile.ts'

// In-memory signalling and playout tests. No network access.
const first='Понял вас. Больше беспокоить не будем.'
const last='До свидания!'
const complete=first+' '+last
const offer='Удобно сейчас говорить?'
const question='А сейчас удобно говорить?'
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
function start(t:TestContext,voice:CampaignVoice,synth?:Synthesize,lookup?:Promise<unknown>,stt?:SttPort){
  t.mock.timers.enable({apis:['setTimeout']})
  const api=new Wire(),pbx=new Wire(),abort=new AbortController()
  const dir=mkdtempSync(join(tmpdir(),'glas-campaign-'))
  let actions=0
  const task=conduct({
    id:'',callerId:'robot',voice,speechkit:!!stt,instructions:'',signal:abort.signal,recordingPath:join(dir,'ack.wav'),
    tools:[{name:'search_kb',parameters:{},description:''}],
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

for(const voice of ['omni','elevenlabs','marin','cedar'] as const){
  test('Позднее приветствие не перебивает текущую тему и не запускает действие · '+voice,async t=>{
    const rendered:string[]=[]
    const {api,pbx,speak,created,done,search,actions}=start(t,voice,()=>({
      write:part=>rendered.push(part),finish(){},cancel(){}
    }))
    t.mock.timers.tick(351)
    const greeting=api.events('response.create')[0].response
    assert.equal(greeting.metadata.purpose,'opening')
    assert.ok(greeting.instructions.includes(introduction)===(voice==='omni'))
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
    if(voice==='omni'||voice==='elevenlabs'){
      done('valid',complete)
      assert.deepEqual(rendered,[complete])
    }else{
      search('valid')
      assert.equal(actions(),1)
    }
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

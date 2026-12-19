import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import test from 'node:test'
import { WebSocket } from 'ws'
import { createEleven, validateElevenConfig } from './eleven.ts'

// Local protocol checks only. The speech used for the byte-for-byte replay
// is a previous GPT-Live sample and is never attributed to ElevenLabs.
const script='А, ну давайте я вам тогда чуть позже перезвоню. Во сколько вам удобно?'
const recording=resolve(import.meta.dirname,'../.runtime/fixtures/tts/phone.wav')
const config={key:randomBytes(32).toString('hex'),voiceId:randomBytes(10).toString('hex')}
class Socket extends EventEmitter {
  readyState:number=WebSocket.CONNECTING
  bufferedAmount=0
  frames:Array<{text:string,generation_config?:{chunk_length_schedule:number[]}}>=[]
  open() {this.readyState=WebSocket.OPEN;this.emit('open')}
  send(body:string) {this.frames.push(JSON.parse(body))}
  deliver(event:unknown){this.emit('message',Buffer.from(JSON.stringify(event)),false)}
  close(){this.readyState=WebSocket.CLOSED;this.emit('close',1000)}
  terminate(){this.readyState=WebSocket.CLOSED;this.emit('close',1006)}
}

function harness(){
  const socket=new Socket(), audio:Buffer[]=[], events:string[]=[]
  const stream=createEleven(config,{
    audio:b=>audio.push(b),done:()=>events.push('done'),error:code=>events.push(code)
  },(url,opts)=>{
    assert.equal(url.origin,'wss://api.elevenlabs.io')
    assert.equal(url.pathname,'/v1/text-to-speech/'+config.voiceId+'/stream-input')
    assert.equal(url.searchParams.get('output_format'),'alaw_8000')
    assert.equal(url.searchParams.get('language_code'),'ru')
    assert.equal(url.searchParams.get('model_id'),'eleven_flash_v2_5')
    assert.ok(!url.href.includes(config.key))
    assert.equal(opts.headers?.['xi-api-key'],config.key)
    assert.equal(opts.followRedirects,false)
    return socket as unknown as WebSocket
  })
  return {socket,stream,audio,events}
}

test('Дельты внутри слов, ранняя отправка, единственный EOS, данные ключа только в заголовке',()=>{
  const {socket,stream}=harness()
  stream.write(script.slice(0,8))
  assert.equal(socket.frames.length,0)
  socket.open()
  for(const char of script.slice(8))stream.write(char)
  assert.equal(socket.frames[0].text,' ')
  assert.equal(socket.frames[0].generation_config?.chunk_length_schedule[0],50)
  assert.ok(socket.frames.slice(1).map(m=>m.text).join('').length>=50)
  stream.finish()
  stream.write(script)
  stream.finish()
  const text=socket.frames.slice(1,-1).map(m=>m.text)
  assert.ok(text.every(chunk=>/\S $/u.test(chunk)))
  assert.equal(text.join(''),script+' ')
  assert.equal(socket.frames.at(-1)?.text,'')
  assert.ok(!JSON.stringify(socket.frames).includes(config.key))
  stream.cancel()
})

test('Уже готовая короткая фраза до открытия сокета отправляется сразу после BOS',()=>{
  const {socket,stream,events}=harness()
  const phrase=script.slice(script.indexOf('Во сколько'))
  stream.write(phrase)
  stream.finish()
  socket.open()
  assert.deepEqual(socket.frames.map(m=>m.text),[' ',phrase+' ',''])
  socket.deliver({audio:null,isFinal:true})
  assert.deepEqual(events,['eleven_no_audio'])
})

test('Запись голоса проходит в G.711 A-law по частям без потерь, обе формы финального события',t=>{
  if(!existsSync(recording)||spawnSync('ffmpeg',['-version']).status!==0)
    return t.skip('Нужны FFmpeg и локальная запись голоса')
  const pcma=execFileSync('ffmpeg',['-v','error','-i',recording,'-ar','8000','-ac','1','-f','alaw','pipe:1'])
  assert.ok(pcma.length>160)
  for(const field of ['isFinal','is_final']){
    const {socket,stream,events,audio}=harness()
    socket.open()
    stream.write(script+' ')
    socket.deliver({audio:pcma.subarray(0,159).toString('base64')})
    assert.deepEqual(audio,[pcma.subarray(0,159)])
    stream.finish()
    assert.deepEqual(events,[])
    socket.deliver({audio:pcma.subarray(159).toString('base64')})
    socket.deliver({audio:null,[field]:true})
    socket.deliver({audio:pcma.subarray(0,159).toString('base64')})
    socket.emit('error',Error())
    assert.deepEqual(Buffer.concat(audio),pcma)
    assert.deepEqual(events,['done'])
    assert.equal(socket.readyState,WebSocket.CLOSED)
  }
})

test('Перебивание до открытия, во время генерации и после EOS гасит все поздние события',()=>{
  for(const phase of ['opening','writing','finishing']){
    const {socket,stream,events,audio}=harness()
    stream.write(script)
    if(phase!=='opening')socket.open()
    if(phase==='finishing')stream.finish()
    const frames=socket.frames.length
    stream.cancel()
    stream.cancel()
    assert.equal(socket.readyState,WebSocket.CLOSED)
    socket.emit('open')
    stream.write(script)
    stream.finish()
    socket.deliver({audio:Buffer.from([0xd5]).toString('base64')}) // G.711 A-law silence
    socket.deliver({isFinal:true})
    socket.emit('error',Error())
    assert.equal(socket.frames.length,frames)
    assert.deepEqual(events,[])
    assert.deepEqual(audio,[])
  }
})

test('Отказ провайдера и повреждённый ответ не раскрывают ключ и не считаются успехом',()=>{
  for(const [msg,expected] of [
    [{error:config.key},'eleven_rejected'],
    [{audio:'not base64'},'eleven_audio_invalid']
  ] as const){
    const {socket,stream,events,audio}=harness()
    socket.open()
    stream.write(script)
    stream.finish()
    socket.deliver(msg)
    socket.close()
    socket.emit('error',Error(config.key))
    assert.deepEqual(events,[expected])
    assert.deepEqual(audio,[])
  }
  const {socket,events}=harness()
  socket.emit('unexpected-response',{}, {statusCode:401,resume(){}})
  assert.deepEqual(events,['eleven_http_401'])
})

test('Таймаут подключения закрывает зависший поток',t=>{
  t.mock.timers.enable({apis:['setTimeout']})
  const {events,socket}=harness()
  t.mock.timers.tick(7000)
  assert.deepEqual(events,['eleven_timeout'])
  assert.equal(socket.readyState,WebSocket.CLOSED)
})

test('Валидация настроек исключает подстановку URL и заголовков',()=>{
  assert.deepEqual(validateElevenConfig({...config,key:config.key+'\n'}),config)
  assert.throws(()=>validateElevenConfig({...config,key:config.key+'\nHeader: value'}),/^Error: eleven_key_invalid$/)
  assert.throws(()=>validateElevenConfig({...config,voiceId:'../stream-input?other'}),/^Error: eleven_voice_invalid$/)
})

import {PhoneInput} from './input.ts'
import {loadPrices} from '../../platform/server/prices.ts'
import {GrainMemory} from '../../platform/server/grain.ts'
import {authorize,gigaChat,gigaPost,sentences,warmGiga} from '../../platform/server/gigachat.ts'
import {audio} from './fast-speech.ts'
// One explicitly requested test call. Asterisk can only dial the local labuser.
import {WebSocket} from 'ws'
import {LocalPhone,localToken} from './local-ami.ts'
import {randomBytes} from 'node:crypto'
import {readFileSync,lstatSync} from 'node:fs'
import {join} from 'node:path'
import {spawnSync} from 'node:child_process'
import {once} from 'node:events'
import {elevenConfig} from './eleven.ts'
import {setTimeout as delay} from 'node:timers/promises'

const diagnostic=process.argv[2]==='--diagnostic'
if(!diagnostic&&process.argv[2]!=='--giga')throw Error('Choose --diagnostic or --giga')
function key(name:string){
 const file=join(import.meta.dirname,'../.runtime',name+'.key')
 const stat=lstatSync(file)
 if(!stat.isFile()||stat.uid!==process.getuid?.()||(stat.mode&0o077)||stat.size>1024)throw Error('Private key file required')
 return readFileSync(file,'utf8').trim()
}
const nx=key('nexara')
const giga=diagnostic?'':key('gigachat')
const eleven=diagnostic?null:elevenConfig()
const tag=randomBytes(16).toString('hex')
const detector=new PhoneInput()
let playing=false
const phone=new LocalPhone()
let media:WebSocket|undefined,asr:WebSocket|undefined
let current:AbortController|undefined,started=false,closed=false,count=0,latest=-1
let parts:string[]=[],flush:NodeJS.Timeout|undefined
const history:{role:string,content:string}[]=[]
const memory=new GrainMemory()
const test=process.env.GLAS_SYNTHETIC_TEST==='1'
const prices=loadPrices()
let callStart=0,lastWarm=-Infinity
const lifetime=new AbortController()
function warm(){
 if(diagnostic||performance.now()-lastWarm<5000)return
 lastWarm=performance.now()
 const signal=AbortSignal.any([lifetime.signal,AbortSignal.timeout(4000)])
 void warmGiga(signal).catch(()=>{})
 void fetch('https://api.elevenlabs.io/v1/models',{signal,redirect:'error'}).then(res=>res.arrayBuffer()).catch(()=>{})
}
// Only the current call may reuse a spoken offer. Never write its terms to disk.
let preview:{text:string,data:Promise<Buffer|null>,controller:AbortController}|undefined
function prepareSummary(){
 if(!eleven||!memory.lot.volume||!memory.lot.price)return
 const text=memory.summary()
 if(text===preview?.text)return
 preview?.controller.abort()
 const controller=new AbortController()
 const config=eleven
 const data=(async()=>{
  const chunks:Buffer[]=[]
  for await(const chunk of audio(config,text,controller.signal))chunks.push(chunk)
  return Buffer.concat(chunks)
 })().catch(()=>null)
 preview={text,data,controller}
}
async function* speak(text:string,signal:AbortSignal){
 if(preview?.text===text){
  const data=await preview.data
  signal.throwIfAborted()
  if(data){yield data;return}
 }
 if(eleven){yield* audio(eleven,text,signal);return}
 const response=await fetch('http://127.0.0.1:4343/api/milena',{method:'POST',redirect:'error',
  headers:{'Content-Type':'application/json'},body:JSON.stringify({text}),signal})
 if(!response.ok)throw Error('local voice')
 const out=spawnSync('ffmpeg',['-loglevel','error','-i','pipe:0','-ac','1','-ar','8000','-f','alaw','pipe:1'],
  {input:Buffer.from(await response.arrayBuffer()),timeout:5000})
 if(out.status||!out.stdout.length)throw Error('audio conversion')
 yield out.stdout
}

async function respond(text:string,signal:AbortSignal){
 const begin=performance.now()
 const fixed=diagnostic?'Реплика принята.':memory.accept(text,prices)
 if(fixed==='')return
 history.push({role:'user',content:text})
 if(history.length>24)history.splice(0,history.length-24)
 const stats={source:fixed?'rules':'GigaChat',modelMs:0,audioMs:0}
 let answer=fixed
 if(!answer){
  const context='Ты голосовая помощница закупщика зерна. Ответь по существу одним коротким предложением на русском. Не задавай вопросов, не обещай сделку, не выдумывай цены и условия. Текущая партия '+JSON.stringify(memory.lot)
  const response=await gigaChat(giga,[{role:'system',content:context},...history],AbortSignal.any([signal,AbortSignal.timeout(8000)]),gigaPost,true)
  for await(const sentence of sentences(response)){
   if(sentence){answer=memory.safeModel(sentence);break}
  }
  stats.modelMs=Math.round(performance.now()-begin)
 }
 if(!answer)throw Error('empty reply')
 signal.throwIfAborted()
 if(test)console.log('Ответ',answer)
 let pending=Buffer.alloc(0),sent=0,origin=0
 for await(const chunk of speak(answer,signal)){
  signal.throwIfAborted()
  pending=Buffer.concat([pending,chunk])
  while(pending.length>=160){
   if(media?.readyState!==WebSocket.OPEN)return
   if(!sent){
    stats.audioMs=Math.round(performance.now()-begin)
    console.log('Первый пакет',stats,'мс от начала звонка',Math.round(performance.now()-callStart))
    origin=performance.now()
    memory.mark(answer)
    if(fixed&&answer!==memory.summary()&&!memory.ended)prepareSummary()
   }
   playing=true
   media.send(pending.subarray(0,160))
   pending=pending.subarray(160)
   sent++
   const wait=origin+20*sent-performance.now()
   if(wait>0)await delay(wait,undefined,{signal})
   else if(wait< -60)origin-=wait
  }
 }
 if(pending.length&&media?.readyState===WebSocket.OPEN&&!signal.aborted){
  const frame=Buffer.alloc(160,0xd5)
  pending.copy(frame);media.send(frame)
 }
 if(!diagnostic&&!signal.aborted)history.push({role:'assistant',content:answer})
}
async function stop(reason:string){
 if(closed)return
 closed=true
 lifetime.abort()
 detector.finish()
 preview?.controller.abort()
 current?.abort()
 clearTimeout(deadline)
 clearTimeout(flush)
 console.log(reason,'Реплик:',count)
 if(media?.readyState===WebSocket.OPEN)media.send('HANGUP')
 media?.close()
 asr?.close()
 await phone.close()
}
const deadline=setTimeout(()=>void stop('Лимит времени'),90000)
async function run(){
 await phone.login(true)
 const state=await phone.state()
 if(!state.registered||state.busy)throw Error('Линия занята или не зарегистрирована')
 if(!diagnostic){
  const auth=await authorize(giga,AbortSignal.timeout(12000))
  if(typeof auth!=='string')throw Error('giga_auth')
 }
 const ws=media=new WebSocket('ws://127.0.0.1:8787/media','platform',{headers:{
  Authorization:'Bearer '+localToken('voice-control'),'x-call-tag':tag},handshakeTimeout:4000})
 ws.on('error',()=>void stop('Ошибка АТС'))
 ws.on('close',()=>void stop('Отбой'))
 const [reserved]=await once(ws,'message',{signal:AbortSignal.timeout(5000)})
 if(String(reserved)!=='RESERVED')throw Error('Нет резерва')
 ws.on('message',(buf,binary)=>{
  if(binary&&!closed){
   if(started&&asr?.readyState===WebSocket.OPEN){
    if(asr.bufferedAmount>16000)return void stop('Задержка сети')
    // Detect a sustained local onset without waiting for the cloud round trip.
    const before=detector.stats().inputOnsets
    detector.push(buf as Buffer,playing)
    if(detector.stats().inputOnsets>before)warm()
    if(playing&&detector.stats().inputOnsets>before){
     playing=false
     current?.abort()
     ws.send('FLUSH_MEDIA')
     if(test)console.log('Перебивание',Math.round(performance.now()-callStart))
    }
    asr.send(buf)
   }
  }else if(String(buf).startsWith('MEDIA_START')){
   if(!/format[:=]alaw/.test(String(buf)))return void stop('Формат линии')
   phone.answered();started=true;callStart=performance.now();console.log('Ответ абонента')
  }
 })
 const stt=asr=new WebSocket('wss://streaming.nexara.ru/v1/transcribe?encoding=pcm_alaw&sample_rate=8000&turn_detection=smart&delay_ms=240',
  {headers:{Authorization:'Bearer '+nx},handshakeTimeout:12000,followRedirects:false})
 stt.on('error',()=>void stop('Ошибка подключения Nexara'))
 stt.on('close',()=>void stop('Nexara отключена'))
 const [hello]=await once(stt,'message',{signal:AbortSignal.timeout(14000)})
 if(JSON.parse(String(hello)).type!=='session.created')throw Error('Сессия Nexara недоступна')
 stt.on('message',raw=>{
  const e=JSON.parse(String(raw))
  if(test&&e.type==='transcript')console.log('ASR',e.turn,Math.round(performance.now()-callStart),e.text)
  if(e.type==='error')return void stop('Ошибка Nexara')
  if(e.type==='speech.started'){
   clearTimeout(flush)
   latest=e.turn
   warm()
   current?.abort()
   if(ws.readyState===WebSocket.OPEN)ws.send('FLUSH_MEDIA')
  }
  if(test&&['turn.end','speech.started'].includes(e.type))console.log(e.type,e.turn,Math.round(performance.now()-callStart),e.end??e.start)
  if(e.type==='turn.end'&&e.text?.trim()){
   parts.push(e.text.trim())
   clearTimeout(flush)
   if(e.turn<latest)return
   flush=setTimeout(()=>{
    if(closed)return
    const text=parts.join(' ')
    parts=[]
    count++
    if(diagnostic||test)console.log(count,text,'начало ответа',Math.round(performance.now()-callStart))
    current?.abort()
    const token=current=new AbortController()
    void respond(text,token.signal).then(()=>{
     if(!token.signal.aborted&&memory.ended)setTimeout(()=>void stop('Завершено'),450)
    }).catch(err=>{
     if(!token.signal.aborted)void stop(String(err.message).slice(0,50))
    }).finally(()=>{if(current===token)playing=false})
   },/(?:^|\s)(?:поправка|точнее|то есть|отгрузка из [а-яё-]+|нет|но|и)[.,]?$/iu.test(e.text.trim())?340:25)
  }
 })
 phone.onFailure=()=>void stop('Нет ответа')
 if(!closed)await phone.originate(tag)
}
run().catch(()=>{process.exitCode=1;void stop('Не удалось начать тест')})

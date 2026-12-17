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
const phone=new LocalPhone()
let media:WebSocket|undefined,asr:WebSocket|undefined
let current:AbortController|undefined,started=false,closed=false,count=0,latest=-1
let parts:string[]=[],flush:NodeJS.Timeout|undefined
const history:{role:string,content:string}[]=[]
const task='Ты ИИ-помощница по закупке зерна. Уточни культуру, объём, цену за тонну, НДС и отгрузку. Исправления имеют приоритет. Отвечай кратко словами.'
async function post(path:string,data:object,signal:AbortSignal){
 const res=await fetch('http://127.0.0.1:4343/api/'+path,{method:'POST',redirect:'error',
  headers:{'Content-Type':'application/json'},body:JSON.stringify(data),signal})
 if(!res.ok)throw Error(path+' HTTP '+res.status)
 return res
}
async function respond(text:string,signal:AbortSignal){
 const begin=performance.now()
 let answer='Реплика принята.'
 if(!diagnostic){
  history.push({role:'user',content:text})
  const res=await post('dialog',{messages:history.slice(-24),task,key:giga,provider:'giga'},signal)
  answer=(await res.json()).text
 }
 const response=await post(eleven?'eleven':'milena',eleven?{text:answer,key:eleven.key,voice:eleven.voiceId}:{text:answer},signal)
 const audio=Buffer.from(await response.arrayBuffer())
 const out=spawnSync('ffmpeg',['-loglevel','error','-i','pipe:0','-ac','1','-ar','8000','-f','alaw','pipe:1'],{input:audio,timeout:5000})
 if(out.status||!out.stdout.length)throw Error('audio conversion')
 signal.throwIfAborted()
 console.log('Ответ готов, мс',Math.round(performance.now()-begin))
 for(let pos=0;pos<out.stdout.length;pos+=160){
  signal.throwIfAborted()
  if(media?.readyState!==WebSocket.OPEN)return
  const frame=Buffer.alloc(160,0xd5)
  out.stdout.copy(frame,0,pos,pos+160)
  media.send(frame)
  await delay(20,undefined,{signal})
 }
 if(!diagnostic)history.push({role:'assistant',content:answer})
}
async function stop(reason:string){
 if(closed)return
 closed=true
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
 const ws=media=new WebSocket('ws://127.0.0.1:8787/media','platform',{headers:{
  Authorization:'Bearer '+localToken('voice-control'),'x-call-tag':tag},handshakeTimeout:4000})
 ws.on('error',()=>void stop('Ошибка АТС'))
 ws.on('close',()=>void stop('Отбой'))
 const [reserved]=await once(ws,'message',{signal:AbortSignal.timeout(5000)})
 if(String(reserved)!=='RESERVED')throw Error('Нет резерва')
 ws.on('message',(buf,binary)=>{
  if(binary){
   if(started&&asr?.readyState===WebSocket.OPEN){
    if(asr.bufferedAmount>16000)return void stop('Задержка сети')
    asr.send(buf)
   }
  }else if(String(buf).startsWith('MEDIA_START')){
   if(!/format[:=]alaw/.test(String(buf)))return void stop('Формат линии')
   phone.answered();started=true;console.log('Ответ абонента')
  }
 })
 const stt=asr=new WebSocket('wss://streaming.nexara.ru/v1/transcribe?encoding=pcm_alaw&sample_rate=8000&turn_detection=smart&delay_ms=480',
  {headers:{Authorization:'Bearer '+nx},handshakeTimeout:12000,followRedirects:false})
 stt.on('error',()=>void stop('Ошибка подключения Nexara'))
 stt.on('close',()=>void stop('Nexara отключена'))
 const [hello]=await once(stt,'message',{signal:AbortSignal.timeout(14000)})
 if(JSON.parse(String(hello)).type!=='session.created')throw Error('Сессия Nexara недоступна')
 stt.on('message',raw=>{
  const e=JSON.parse(String(raw))
  if(e.type==='error')return void stop('Ошибка Nexara')
  if(e.type==='speech.started'){
   clearTimeout(flush)
   latest=e.turn
   current?.abort()
   if(ws.readyState===WebSocket.OPEN)ws.send('FLUSH_MEDIA')
  }
  if(e.type==='turn.end'&&e.text?.trim()){
   parts.push(e.text.trim())
   clearTimeout(flush)
   if(e.turn<latest)return
   flush=setTimeout(()=>{
    if(closed)return
    const text=parts.join(' ')
    parts=[]
    count++
    if(diagnostic)console.log(count,text)
    current?.abort()
    const token=current=new AbortController()
    void respond(text,token.signal).catch(err=>{if(!token.signal.aborted)void stop(String(err.message).slice(0,50))})
   },350)
  }
 })
 phone.onFailure=()=>void stop('Нет ответа')
 if(!closed)await phone.originate(tag)
}
run().catch(()=>{process.exitCode=1;void stop('Не удалось начать тест')})

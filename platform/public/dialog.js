const el=id=>document.getElementById(id)
const status=text=>el('status').textContent=text
const value=id=>el(id).value.trim()
const messages=[]
let ctx,source,request,session
const playing=new Set()
async function playStream(res,signal){
 const reader=res.body.getReader()
 let next=0,carry=new Uint8Array(0)
 while(true){
  const {done,value}=await reader.read()
  signal.throwIfAborted()
  const data=new Uint8Array(carry.length+(value?.length||0))
  data.set(carry)
  if(value)data.set(value,carry.length)
  if(!done&&data.length<1920){carry=data;continue}
  const n=Math.floor(data.length/2)
  carry=data.slice(n*2)
  if(n){
   const sample=new Int16Array(data.buffer,0,n)
   const buffer=ctx.createBuffer(1,n,16000)
   const dst=buffer.getChannelData(0)
   for(let i=0;i<n;i++)dst[i]=sample[i]/32768
   const part=ctx.createBufferSource()
   part.buffer=buffer
   part.connect(ctx.destination)
   playing.add(part)
   part.onended=()=>playing.delete(part)
   next=Math.max(next,ctx.currentTime+0.02)
   part.start(next)
   next+=buffer.duration
   status('Говорю…')
  }
  if(done)break
 }
 if(!next)throw Error('Нет аудио')
 await new Promise(resolve=>setTimeout(resolve,Math.max(0,next-ctx.currentTime)*1000))
 signal.throwIfAborted()
 status(session?'Слушаю':'Готово')
}
function unlock(){
 ctx??=new AudioContext({sampleRate:16000})
 return ctx.resume()
}
function interrupt(){
 request?.abort()
 for(const part of playing)part.stop()
 playing.clear()
 source?.stop()
 source=null
 request=null
}
function show(role,content){
 messages.push({role,content})
 if(messages.length>24)messages.shift()
 const p=document.createElement('p')
 p.className=role
 p.textContent=content
 el('log').append(p)
 el('log').scrollTop=el('log').scrollHeight
}
const brainKey=()=>value(value('provider')==='giga'?'giga':'brain')
el('provider').onchange=()=>{
 interrupt()
 messages.length=0
 el('log').replaceChildren()
 const giga=value('provider')==='giga'
 el('brain').hidden=giga
 el('giga').hidden=!giga
 el('info').textContent=giga?'До 24 сообщений и задача отправляются в GigaChat. Персональная квота только для некоммерческих тестов.':'До 24 сообщений и задача отправляются в OpenAI. API оплачивается отдельно.'
 status('История очищена')
}
function ready(preview=false){
 if(!preview&&!brainKey()){status('Введите ключ выбранной модели');return false}
 if(value('tts')==='eleven'&&(!value('eleven')||!value('voice'))){
  status('Укажите ключ ElevenLabs и Voice ID или выберите Милену');return false
 }
 return true
}
async function post(path,data,signal){
 const res=await fetch('/api/'+path,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(data),signal})
 if(!res.ok)throw Error((await res.json()).error||'Ошибка запроса')
 return res
}
async function respond(text){
 if(!ready(!text))return
 interrupt()
 const token=request=new AbortController()
 const {signal}=token
 try{
  await unlock()
  let answer='Здравствуйте! Удобно сейчас обсудить цену пшеницы за тонну?'
  if(text){
   show('user',text)
   status(value('provider')==='giga'?'GigaChat отвечает…':'GPT-5.4 отвечает…')
   const res=await post('dialog',{messages,task:value('task'),grain:el('grain').checked,key:brainKey(),provider:value('provider')},signal)
   answer=(await res.json()).text
   signal.throwIfAborted()
   show('assistant',answer)
  }
  status('Готовлю голос…')
  const res=await post(value('tts'),value('tts')==='eleven'?{pcm:true,text:answer,key:value('eleven'),voice:value('voice')}:{text:answer},signal)
  if(res.headers.get('content-type')?.includes('application/octet-stream')){
   await playStream(res,signal)
   return
  }
  const audio=await ctx.decodeAudioData(await res.arrayBuffer())
  signal.throwIfAborted()
  source=ctx.createBufferSource()
  source.buffer=audio
  source.connect(ctx.destination)
  source.onended=()=>{if(!signal.aborted){source=null;status(session?'Слушаю':'Готово')}}
  source.start()
  status('Говорю…')
 }catch(e){if(!signal.aborted)status(e.message)}
}
el('tts').onchange=()=>el('settings').hidden=value('tts')!=='eleven'
el('preview').onclick=()=>respond('')
el('stop').onclick=()=>{interrupt();status(session?'Слушаю':'Остановлено')}
document.querySelector('form').onsubmit=e=>{
 e.preventDefault()
 if(value('msg')&&ready()){respond(value('msg'));el('msg').value=''}
}
function closeMic(reason){
 const s=session
 session=null
 clearTimeout(s?.flush)
 s?.stream?.getTracks().forEach(t=>t.stop())
 s?.input?.disconnect()
 s?.node?.disconnect()
 s?.ws?.close()
 el('mic').textContent='Включить микрофон'
 interrupt()
 status(reason)
}
el('mic').onclick=async()=>{
 if(session)return closeMic('Микрофон выключен')
 if(!ready())return
 if(!value('key').startsWith('nx-'))return status('Введите ключ Nexara')
 const s=session={}
 el('mic').textContent='Выключить микрофон'
 status('Подключаю микрофон…')
 try{
  await unlock()
  if(!window.pcmLoaded){await ctx.audioWorklet.addModule('/pcm.js');window.pcmLoaded=true}
  if(session!==s)return
  s.stream=await navigator.mediaDevices.getUserMedia({audio:{channelCount:1,echoCancellation:true,noiseSuppression:true}})
  if(session!==s)return s.stream.getTracks().forEach(t=>t.stop())
  const ws=s.ws=new WebSocket('wss://streaming.nexara.ru/v1/transcribe?encoding=pcm_f32le&sample_rate=16000&delay_ms=240&turn_detection=smart',['nexara-key',value('key')])
  ws.onclose=()=>{if(session===s)closeMic('Nexara отключена. Проверьте сеть, ключ и баланс.')}
  let latest=-1,parts=[]
  ws.onmessage=e=>{
   if(session!==s)return
   const event=JSON.parse(e.data)
   if(event.type==='error')return closeMic('Ошибка Nexara. Проверьте параметры и ключ.')
   if(event.type==='session.created'){
    s.input=ctx.createMediaStreamSource(s.stream)
    s.node=new AudioWorkletNode(ctx,'microphone')
    s.node.port.onmessage=({data})=>{
     if(ws.readyState!==1)return
     if(ws.bufferedAmount>128000)return closeMic('Медленное соединение. Подключитесь заново.')
     ws.send(data)
    }
    s.input.connect(s.node).connect(ctx.destination)
    status('Слушаю')
   }
   if(event.type==='speech.started'){clearTimeout(s.flush);latest=event.turn;interrupt();status('Слушаю…')}
   if(event.type==='turn.end'&&event.text?.trim()){
    parts.push(event.text.trim())
    clearTimeout(s.flush)
    if(event.turn<latest)return
    s.flush=setTimeout(()=>{
     if(session===s)respond(parts.join(' '))
     parts=[]
    },/(?:^|\s)(?:поправка|точнее|то есть|нет|но)[.,]?$/iu.test(event.text.trim())?340:25)
   }
  }
 }catch{if(session===s)closeMic('Проверьте разрешение на микрофон и ключ Nexara.')}
}
window.addEventListener('pagehide',()=>closeMic('Микрофон выключен'))

// Local AMI control. No phone number, external trunk or user-supplied target.
import {createConnection} from 'node:net'
import {once} from 'node:events'
import {readFileSync} from 'node:fs'
import {randomUUID} from 'node:crypto'
import {setTimeout as delay} from 'node:timers/promises'
import {join} from 'node:path'
import {voiceLabels} from './voice/local-profile.ts'
import {profileOf} from './voice/profiles.ts'
import {directChannelId} from './voice/rtcp.ts'
import {LocalPhone} from './voice/local-ami.ts'
const task=process.argv[2]??'status'
const profile=profileOf(process.argv[3])
if(process.argv.length>4 || (process.argv[3]!==undefined && !['probe','realtime'].includes(task)))throw Error('Unexpected argument')
const amiKey=readFileSync(join(import.meta.dirname,'.runtime/ami'),'utf8').trim()
const socket=createConnection({host:'127.0.0.1',port:15038})
// Allow time for the local model to warm up before the next AMI command.
socket.setTimeout(100_000,()=>socket.destroy())
socket.on('error',()=>waiter?.())
let buffer=''
let inbox:string[]=[]
let waiter:(()=>void)|undefined
socket.on('data',data=>{
  buffer+=data.toString()
  let end
  while((end=buffer.indexOf('\r\n\r\n'))>=0) {
    inbox.push(buffer.slice(0,end));buffer=buffer.slice(end+4)
    if(waiter)waiter()
  }
})
socket.on('close',()=>waiter?.())
async function event(){
  if(!inbox.length&& !socket.destroyed)await new Promise<void>(r=>{waiter=r})
  waiter=undefined
  const msg=inbox.shift()
  if(!msg)throw Error('AMI disconnected')
  return msg
}
async function request(action:string,fields:Record<string,string>={}){
  const id=randomUUID()
  socket.write(['Action: '+action,'ActionID: '+id,...Object.entries(fields).map(([k,v])=>k+': '+v),'',''].join('\r\n'))
  for(;;){
    const msg=await event()
    if(!msg.includes('ActionID: '+id)||!msg.includes('Response:'))continue
    if(!msg.includes('Response: Success'))throw Error(msg)
    return msg
  }
}
async function cli(cmd:string) {
  return (await request('Command',{Command:cmd})).split('\r\n').filter(l=>l.startsWith('Output:')).map(l=>l.slice(8)).join('\n').trim()
}
async function health(){
 const res=await fetch('http://127.0.0.1:8787/health',{signal:AbortSignal.timeout(2000)})
 if(!res.ok || !(await res.json() as {ready:boolean}).ready)throw Error('Voice service is unavailable')
}
async function realtime(action:'prepare'|'probe'|'disarm'|'bridge'|'echo'){
 const token=readFileSync(join(import.meta.dirname,'.runtime/voice-control'),'utf8').trim()
 const res=await fetch('http://127.0.0.1:8787/'+action,{method:'POST',
   headers:{Authorization:'Bearer '+token,'X-Voice-Profile':profile},redirect:'error',signal:AbortSignal.timeout(92_000)})
 const result=await res.text()
 if(!res.ok)throw Error('Realtime unavailable: '+result)
 if(action==='disarm')return
 const settings=JSON.parse(result)
 if(settings.profile!==profile||typeof settings.pcm!=='boolean')throw Error('Voice profile mismatch')
 if(action==='prepare'||action==='probe')console.log('Realtime ready:',settings.model,voiceLabels[profile],profile)
 if(action==='probe')return
 if(typeof settings.tag!=='string'||!/^[a-f0-9]{32}$/.test(settings.tag))throw Error('Missing media reservation')
 return {suffix:'v(calltag='+settings.tag+')',pcm:settings.pcm as boolean,channelId:directChannelId(settings.tag)}
}
async function run(){
 await once(socket,'connect')
 await request('Login',{Username:'localapp',Secret:amiKey,Events:'off'})
 const contacts=await cli('pjsip show contacts')
 const ready=/Contact:\s+labuser\/sip:.*\bAvail\b/i.test(contacts)
 if(task==='probe')return realtime('probe')
 if(task==='status'||task==='check'){
    console.log('Registered:',ready)
    if(ready){
      const phone=new LocalPhone()
      try{
        await phone.login(false)
        console.log('SIP client:',await phone.client())
      }finally{await phone.close()}
    }
    if(task==='check'){
      for(const q of ['core show version','pjsip show transports','module show like chan_websocket','module show like res_pjsip_registrar','module show like res_pjsip_authenticator_digest','core show channels count'])console.log(await cli(q))
      await health()
      console.log('Voice server ready')
    }
    return
 }
 if(task==='bridge'||task==='bridge-rt'||task==='bridge-pcm'){
    await health()
    if(!/^0 active channels/m.test(await cli('core show channels count')))throw Error('Already busy')
    const options=task==='bridge'?'c(slin16)':task==='bridge-rt'?'c(alaw)':'c(slin16)f(json)'
    const bridge=await realtime('bridge')
    if(!bridge)throw Error('Missing media reservation')
    await cli('channel originate WebSocket/voice/'+options+bridge.suffix+' application Wait 1')
    await delay(1450)
    return
 }
 if(!['call','realtime'].includes(task))throw Error('Usage: node control.ts status|check|bridge|bridge-rt|probe|call|realtime')
 if(!ready)throw Error('Open Zoiper on your iPhone. The SIP line is offline. No call placed.')
 await health()
 if(!/^0 active channels/m.test(await cli('core show channels count')))throw Error('Already busy')
 // One explicit call, only to the authenticated SIP extension.
 const path=await realtime(task==='realtime'?'prepare':'echo')
 if(!path)throw Error('Missing media reservation')
 const options=task==='call'?'c(slin16)':path.pcm?'c(slin16)f(json)':'c(alaw)'
 try {
   if(!/^0 active channels/m.test(await cli('core show channels count')))throw Error('Already busy')
   if(!/Contact:\s+labuser\/sip:.*\bAvail\b/i.test(await cli('pjsip show contacts')))throw Error('SIP client offline')
   console.log(await request('Originate',{Channel:'PJSIP/labuser',ChannelId:path.channelId,Application:'Dial',
     Data:'WebSocket/voice/'+options+path.suffix+',10,S('+(task==='call'?60:178)+')',CallerID:'Voice Lab <robot>',Timeout:'30000',Async:'true'}))
 } catch(e) { await realtime('disarm');throw e }
}
run().catch(e=>{console.error(e.message);process.exitCode=1}).finally(()=>socket.destroy())

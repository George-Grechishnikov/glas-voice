import {spawn} from 'node:child_process'
import {existsSync, lstatSync} from 'node:fs'
import {join} from 'node:path'
import {createInterface} from 'node:readline'
import {pcma} from './pcma.ts'

const runtime=join(import.meta.dirname,'../.runtime')
const python=join(runtime,'stt-venv/bin/python')
const worker=join(import.meta.dirname,'speechkit_stream.py')

// Availability is a local check. A dashboard refresh cannot start an RPC.
export function speechkitConfigured(){
  const cfg=lstatSync(join(runtime,'speechkit-stt.json'),{throwIfNoEntry:false})
  return !!cfg&&cfg.isFile()&&cfg.nlink===1&&cfg.uid===process.getuid?.()&&!(cfg.mode&0o077)&&
    cfg.size>40&&cfg.size<1024&&existsSync(python)&&existsSync(worker)
}

const frame=160, packet=frame*2
export const pauseMs=480
export type SpeechEvents={
  start:(id:string,offset:number,onset:number)=>void,
  stop:(id:string,offset:number,lastSound:number)=>void,
  final:(id:string,text:string)=>void, error:()=>void
}
type Packet={audio:string}|{eou:number,lastSample:number}|{finish:true}
export type SttPort={
  listen:(events:SpeechEvents)=>void, push:(audio:Buffer)=>void, finish:()=>void, close:()=>void,
  metrics:()=>Record<string,number[]|string|number>
}

// Input has already passed through PhoneInput's adaptive WebRTC speech gate.
// Timestamps count *all* forwarded samples, including quiet frames. They share
// Stereo.inputTime's clock, not the wall time of Python or a network response.
export class SpeechFrames {
  private sent=0
  private count=0
  private lastSound=0
  private open=false
  private partial=Buffer.alloc(0)
  private used=0
  private chunk=Buffer.alloc(packet*2)
  private emit:(message:Packet)=>void
  private events:Pick<SpeechEvents,'start'|'stop'>
  private silence:number
  constructor(emit:(message:Packet)=>void,events:Pick<SpeechEvents,'start'|'stop'>,silence=pauseMs){
    this.emit=emit
    this.events=events
    this.silence=silence
  }
  private flush(){
    if(!this.used)return
    this.emit({audio:this.chunk.toString('base64',0,this.used*2)})
    this.used=0
  }
  private boundary(){
    this.flush()
    if(!this.open)return
    this.open=false
    this.events.stop('stt_'+this.count,this.sent/8,this.lastSound/8)
    this.emit({eou:this.count,lastSample:this.lastSound})
  }
  push(input:Buffer){
    const data=this.partial.length?Buffer.concat([this.partial,input]):input
    const limit=data.length-(data.length%frame)
    this.partial=Buffer.from(data.subarray(limit))
    this.decode(data.subarray(0,limit))
  }
  private decode(data:Buffer){
    for(let i=0;i<data.length;i+=frame){
      const size=Math.min(frame,data.length-i)
      let power=0
      for(let j=0;j<size;j++){
        const s=pcma[data[i+j]]
        this.chunk.writeInt16LE(s,this.used++*2)
        power+=s*s
      }
      this.sent+=size
      if(power>size*32768**2*10**(-43/10)){
        if(!this.open){
          this.open=true
          const onset=(this.sent-size)/8
          this.events.start('stt_'+(++this.count),Math.max(0,onset-120),onset)
        }
        this.lastSound=this.sent
      }
      if(this.open&&this.sent-this.lastSound>=this.silence*8)this.boundary()
      else if(this.used===packet)this.flush()
    }
  }
  finish(){
    this.decode(this.partial)
    this.partial.fill(0)
    this.boundary()
    this.chunk.fill(0)
    this.emit({finish:true})
  }
}

export class SpeechKit implements SttPort {
  private proc=spawn(python,['-IB',worker,'--worker'],{
    stdio:['pipe','pipe','ignore'],env:{PATH:process.env.PATH,HOME:process.env.HOME,LANG:'en_US.UTF-8'}
  })
  private setup=Promise.withResolvers<void>()
  private started=false
  private closed=false
  private ending=false
  private events?:SpeechEvents
  private beforeMedia?:()=>void
  private frames?:SpeechFrames
  private queue=new Map<number,{start:number,timeout:NodeJS.Timeout}>()
  private delays:number[]=[]
  private pauses:number[]=[]
  private cursorLag:number[]=[]
  private empty=0
  private uncertain=0
  private issue=''
  private setupTimer=setTimeout(()=>this.fail(),14_000)
  constructor(){
    this.proc.on('error',()=>this.fail())
    this.proc.stdin.on('error',()=>this.fail())
    const input=createInterface({input:this.proc.stdout})
    input.on('line',line=>{
      if(this.closed)return
      try{
        const e=JSON.parse(line)
        if(e.ready===true&&!this.started){
          clearTimeout(this.setupTimer)
          this.started=true
          return this.setup.resolve()
        }
        const item=this.queue.get(e.eou)
        if(e.error)return this.fail(typeof e.error==='string'&&/^stt_[a-z_]{1,48}$/.test(e.error)?e.error:'stt_worker')
        if(!item||this.queue.keys().next().value!==e.eou||
           typeof e.text!=='string'||e.text.length>8192||!this.events)return this.fail()
        clearTimeout(item.timeout)
        this.queue.delete(e.eou)
        this.delays.push(Math.round(performance.now()-item.start))
        this.cursorLag.push(Number.isSafeInteger(e.cursorLagMs)?e.cursorLagMs:0)
        if(!e.text.trim())this.empty++
        if(e.uncertain)this.uncertain++
        this.events.final('stt_'+e.eou,e.text.trim())
      }catch{this.fail('stt_protocol')}
    })
    this.proc.on('close',code=>{
      if(!this.ending||code!==0||this.queue.size)this.fail()
      else this.close()
    })
  }
  async prepare(){await this.setup.promise}
  onUnavailable(callback:()=>void){
    this.beforeMedia=callback
    if(this.closed)callback()
  }
  listen(events:SpeechEvents){
    this.beforeMedia=undefined
    if(!this.started||this.closed||this.frames)return events.error()
    this.events=events
    this.frames=new SpeechFrames(m=>this.send(m),{
      start:events.start,stop:(id,offset,last)=>{
        this.pauses.push(Math.round(offset-last))
        events.stop(id,offset,last)
      }
    })
  }
  private send(message:Packet){
    if(this.closed)return
    if(this.proc.stdin.writableLength>32000)return this.fail()
    if('eou' in message)this.queue.set(message.eou,{
      start:performance.now(),timeout:setTimeout(()=>this.fail('stt_final_timeout'),4500)
    })
    this.proc.stdin.write(JSON.stringify(message)+'\n')
  }
  push(data:Buffer){if(!this.closed&&!this.ending)this.frames?.push(data)}
  finish(){
    if(this.closed||this.ending)return
    this.ending=true
    this.frames?.finish()
    this.proc.stdin.end()
  }
  metrics():Record<string,number[]|number|string>{
    return {speechkitFinalMs:this.delays,speechkitEndpointMs:this.pauses,
      speechkitCursorLagMs:this.cursorLag,speechkitEmpty:this.empty,speechkitUncertain:this.uncertain,
      ...(this.issue?{speechkitIssue:this.issue}:{})}
  }
  private fail(issue='stt_transport'){
    if(this.closed)return
    this.issue=issue
    this.close()
    if(this.events)this.events.error()
    else this.beforeMedia?.()
  }
  close(){
    if(this.closed)return
    this.closed=true
    clearTimeout(this.setupTimer)
    if(!this.started)this.setup.reject(Error('speechkit_unavailable'))
    for(const entry of this.queue.values())clearTimeout(entry.timeout)
    this.queue.clear()
    this.proc.stdin.destroy()
    if(this.proc.exitCode===null)this.proc.kill()
  }
}

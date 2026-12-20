import {spawn} from 'node:child_process'
import {existsSync, lstatSync} from 'node:fs'
import {isAbsolute,join} from 'node:path'
import {createInterface} from 'node:readline'
import {pcma} from './pcma.ts'
import {SttRescue,type LocalTranscript,type Standby} from './stt-rescue.ts'
import type {SpeakerFocus} from './speaker-focus.ts'

const runtime=join(import.meta.dirname,'../.runtime')
// A Linux release may keep its private data outside the code directory.
// The launcher and Python must check exactly the same non-symlink parent.
const secrets=process.env.GLAS_SPEECHKIT_DIR||runtime
if(!isAbsolute(secrets))throw Error('speechkit_directory')
const python=join(runtime,'stt-venv/bin/python')
const worker=join(import.meta.dirname,'speechkit_stream.py')

// Availability is a local check. A dashboard refresh cannot start an RPC.
export function speechkitConfigured(){
  try{
    const dir=lstatSync(secrets)
    if(!dir.isDirectory()||dir.uid!==process.getuid?.()||dir.mode&0o077)return false
    const cfg=lstatSync(join(secrets,'speechkit-stt.json'))
    return cfg.isFile()&&cfg.nlink===1&&cfg.uid===process.getuid?.()&&!(cfg.mode&0o077)&&
      cfg.size>40&&cfg.size<1024&&existsSync(python)&&existsSync(worker)
  }catch{return false}
}

const frame=160, packet=frame*2
export const pauseMs=480
export type SpeechEvents={
  start:(id:string,offset:number,onset:number)=>void,
  frame?:(id:string,chunk:Buffer,audible:boolean,loud:boolean,peak:boolean)=>void,
  confirmed?:(id:string)=>void,
  stop:(id:string,offset:number,lastSound:number)=>void,
  lateEvidence?:(id:string,text:string)=>void,
  final:(id:string,text:string,raw?:string)=>void, error:()=>void
}
type Packet={audio:string}|{eou:number,lastSample:number}|{finish:true}
type FrameEvents=Pick<SpeechEvents,'start'|'confirmed'|'stop'|'frame'>&{quiet?:(id:string,received:number,expected:number)=>void}
export type SttPort={
  focus?:SpeakerFocus,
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
  private confirmed=false
  private evidence:number[]=[]
  private partial=Buffer.alloc(0)
  private used=0
  private chunk=Buffer.alloc(packet*2)
  private emit:(message:Packet)=>void
  private events:FrameEvents
  private silence:number
  constructor(emit:(message:Packet)=>void,events:FrameEvents,silence=pauseMs){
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
      const audible=power>size*32768**2*10**(-43/10)
      if(audible){
        if(!this.open){
          this.open=true
          this.confirmed=false
          this.evidence.length=0
          const onset=(this.sent-size)/8
          this.events.start('stt_'+(++this.count),Math.max(0,onset-120),onset)
        }
        this.lastSound=this.sent
      }
      const level=power/(size*32768**2)
      const loud=size===frame&&level>=10**(-26/10),peak=size===frame&&level>=10**(-22/10)
      if(this.open)this.events.frame?.('stt_'+this.count,data.subarray(i,i+size),audible,loud,peak)
      // Separate recognition from barge-in. Count full, already VAD-filtered
      // frames, including silence in the window. A single loud impulse
      // cannot pull an RMS average over the threshold and stop playback.
      if(this.open&&!this.confirmed&&this.events.confirmed&&size===frame){
        this.evidence.push(peak?2:loud?1:0)
        if(this.evidence.length>14)this.evidence.shift()
        let voiced=0,peaks=0
        for(const v of this.evidence){
          if(v)voiced++
          if(v===2)peaks++
        }
        if(voiced>=9&&peaks>=3){
          this.confirmed=true
          this.events.confirmed('stt_'+this.count)
        }
      }
      if(this.open&&this.sent-this.lastSound===240*8&&this.silence>240)
        this.events.quiet?.('stt_'+this.count,this.sent,this.lastSound+this.silence*8)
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

function launchWorker(){
  return spawn(python,['-IB',worker,'--worker'],{
    stdio:['pipe','pipe','ignore'],env:{PATH:process.env.PATH,HOME:process.env.HOME,LANG:'en_US.UTF-8',
      // On this Mac gRPC's bundled DNS resolver stalled before opening TLS.
      // Use the system resolver only for this process, before importing grpc.
      GLAS_SPEECHKIT_DIR:secrets,GRPC_DNS_RESOLVER:'native'}
  })
}
type PendingFinal={
  start:number,timeout:NodeJS.Timeout,
  previewTimer?:NodeJS.Timeout,preview?:Promise<LocalTranscript>,recovered?:boolean,
  candidate?:LocalTranscript
}
// The cloud gets first choice, including when a speculative local decode
// is already available. This clock starts after the full 480 ms endpoint.
const fastPreviewMs=120,fastChoiceMs=240
const previewAfterMs=400, standbyTimeoutMs=700, finalBudgetMs=1000, cloudOnlyTimeoutMs=4500

export class SpeechKit implements SttPort {
  focus?:SpeakerFocus
  private proc:ReturnType<typeof launchWorker>
  private rescue?:SttRescue
  private readonly launched=performance.now()
  private readyMs?:number
  private setup=Promise.withResolvers<void>()
  private started=false
  private closed=false
  private ending=false
  private events?:SpeechEvents
  private beforeMedia?:()=>void
  private frames?:SpeechFrames
  private queue=new Map<number,PendingFinal>()
  private delays:number[]=[]
  private pauses:number[]=[]
  private cursorLag:number[]=[]
  private cursorOverruns:number[]=[]
  private lateTurns:number[]=[]
  private lateAcks:number[]=[]
  private handoffMs:number[]=[]
  private ackWatch?:NodeJS.Timeout
  private empty=0
  private uncertain=0
  private issue=''
  private setupTimer=setTimeout(()=>this.fail('stt_preflight_timeout'),14_000)
  constructor(standby?:Standby,launch=launchWorker){
    this.proc=launch()
    if(standby)this.rescue=new SttRescue(standby)
    this.proc.on('error',()=>this.fail())
    this.proc.stdin.on('error',()=>this.fail())
    const input=createInterface({input:this.proc.stdout})
    input.on('error',()=>this.fail('stt_transport'))
    input.on('line',line=>{
      if(this.closed||this.rescue?.active)return
      try{
        const e=JSON.parse(line)
        if(e.ready===true&&!this.started){
          clearTimeout(this.setupTimer)
          this.readyMs=Math.round(performance.now()-this.launched)
          this.started=true
          return this.setup.resolve()
        }
        const item=this.queue.get(e.eou)
        if(e.error)return this.fail(typeof e.error==='string'&&/^stt_[a-z_]{1,48}$/.test(e.error)?e.error:'stt_worker')
        if(!item||this.queue.keys().next().value!==e.eou||
           typeof e.text!=='string'||e.text.length>8192||!this.events)return this.fail()
        clearTimeout(item.timeout)
        clearTimeout(item.previewTimer)
        this.queue.delete(e.eou)
        clearTimeout(this.ackWatch)
        this.ackWatch=undefined
        const crossed=e.uncertain&&Number.isSafeInteger(e.cursorOverrunMs)&&e.cursorOverrunMs>0
        if(crossed)this.cursorOverruns.push(e.eou)
        else{
          this.delays.push(Math.round(performance.now()-item.start))
          this.cursorLag.push(Number.isSafeInteger(e.cursorLagMs)?e.cursorLagMs:0)
        }
        const id='stt_'+e.eou,text=e.uncertain?'':e.text.trim()
        if(!text)this.empty++
        if(e.uncertain)this.uncertain++
        // A local result already owns this span. Advance the cloud cursor
        // and retain a complete alternative solely for the post-call audit.
        if(item.recovered){
          if(!crossed)this.lateAcks.push(e.eou)
          if(text)this.events.lateEvidence?.(id,text)
        }else if(this.rescue){
          this.rescue.cloudFinal(id,text,this.events.final)
        }else{
          this.events.final(id,text)
        }
        this.releaseReady()
      }catch{this.fail('stt_protocol')}
    })
    this.proc.on('close',code=>{
      if(this.closed||this.rescue?.active)return
      if(!this.ending||code!==0||[...this.queue.values()].some(p=>!p.recovered))this.fail()
      // A clean EOF can arrive while a per-turn rescue still owns the
      // last span. An explicit close/abort still suppresses publication.
      else if(this.rescue)void this.rescue.drain().then(()=>this.close())
      else this.close()
    })
  }
  async prepare(){
    // A standby must neither delay nor shorten the cloud handshake. Do not
    // dial a SpeechKit call when only the offline recognizer is available.
    void this.rescue?.prepare()
    await Promise.all([this.setup.promise,this.focus?.prepare()])
    if(this.closed)throw Error('speechkit_unavailable')
  }
  onUnavailable(callback:()=>void){
    this.beforeMedia=callback
    if(this.closed)callback()
  }
  listen(events:SpeechEvents){
    this.beforeMedia=undefined
    if(!this.started||this.closed||this.frames)return events.error()
    this.events=events
    // A late standby would be missing the beginning of the audio clock.
    if(this.rescue&&!this.rescue.available){this.rescue.close();this.rescue=undefined}
    this.frames=new SpeechFrames(m=>this.send(m),{
      quiet:(id,received,end)=>this.rescue?.preview(id,received,end),
      confirmed:events.confirmed,
      frame:events.frame,
      start:(id,offset,onset)=>{
        this.rescue?.start(id,offset)
        events.start(id,offset,onset)
      },stop:(id,offset,last)=>{
        this.pauses.push(Math.round(offset-last))
        events.stop(id,offset,last)
        this.rescue?.stop(id,offset)
      }
    })
  }
  private send(message:Packet|{covered:number}){
    if(this.closed||this.rescue?.active)return
    if(this.proc.stdin.writableLength>32000)return this.fail()
    if('eou' in message)this.waitForFinal(message.eou)
    this.proc.stdin.write(JSON.stringify(message)+'\n')
  }
  private releaseReady(){
    if(!this.events||!this.rescue||this.rescue.active||this.closed)return
    // Keep dialogue order even if the second decoder finishes a short
    // follow-up before the preceding turn. Retain the cloud cursor so
    // each late ACK can be matched to its own span exactly once.
    for(const [id,item] of this.queue){
      if(item.recovered)continue
      if(!item.candidate)break
      clearTimeout(item.timeout)
      clearTimeout(item.previewTimer)
      item.recovered=true
      item.preview=undefined
      this.lateTurns.push(id)
      this.handoffMs.push(Math.round(performance.now()-item.start))
      this.rescue.lateFinal('stt_'+id,item.candidate,this.events.final)
      item.candidate=undefined
      if(!this.ending)this.send({covered:id})
    }
    // Two locally answered turns do not prove a dead stream. Allow a
    // delayed or crossed ACK to advance it. The watchdog never delays
    // playback and cannot fire during a single unanswered silence.
    if(!this.ackWatch&&[...this.queue.values()].filter(p=>p.recovered).length>=2)
      this.ackWatch=setTimeout(()=>{
        this.ackWatch=undefined
        if(this.rescue?.available)this.fail('stt_final_timeout')
      },cloudOnlyTimeoutMs)
  }
  private waitForFinal(id:number){
    const standby=this.rescue?.available
    const fast=this.rescue?.eager
    const choiceMs=fast?fastChoiceMs:standbyTimeoutMs
    let emptyPreview:LocalTranscript|undefined
    const expire=()=>{
      if(this.queue.get(id)===item&&!item.recovered)this.fail('stt_final_timeout')
    }
    const recover=(result:LocalTranscript)=>{
      if(this.queue.get(id)!==item||item.recovered)return
      if(!result.text){
        // An empty preview isn't a positive recognition. Give SpeechKit
        // the full turn budget before releasing this span as a gap.
        if(fast)emptyPreview=result
        return
      }
      item.candidate=result
      this.releaseReady()
    }
    const choose=()=>{
      if(this.queue.get(id)!==item||item.recovered||!this.rescue?.available)return
      item.preview??=this.rescue.delayedFinal('stt_'+id)
      if(item.preview)void item.preview.then(recover,expire)
      // Another span (or a discarded early cut) still owns the decoder.
      // Recheck the exact span when it is free, unless a cloud ACK won.
      else if(this.rescue.pendingPreview)void this.rescue.pendingPreview.then(choose,expire)
    }
    const deadline=()=>{
      // A stalled preview may still resolve as a worker failure. Never
      // retire the only working transport on the shorter local budget.
      // On hangup there is no more dialogue to delay. The 4500 ms cloud
      // deadline still fits inside the campaign's 5000 ms drain window.
      const waitingForLocal=fast&&!emptyPreview&&this.rescue?.pendingPreview
      if(!this.rescue?.available||waitingForLocal||(this.ending&&emptyPreview)){
        item.timeout=setTimeout(expire,cloudOnlyTimeoutMs-finalBudgetMs)
      }else if(emptyPreview){
        // Silence or a weak noise must not retire the stream for every
        // subsequent turn. Keep the ordered ACK and watchdog active.
        item.candidate=emptyPreview
        this.releaseReady()
      }else expire()
    }
    const item:PendingFinal={
      start:performance.now(),timeout:setTimeout(()=>{
        if(!standby)return expire()
        item.timeout=setTimeout(deadline,finalBudgetMs-choiceMs)
        choose()
      },standby?choiceMs:cloudOnlyTimeoutMs)
    }
    if(standby)item.previewTimer=setTimeout(()=>{
      if(fast||[...this.queue].find(([,pending])=>!pending.recovered)?.[0]===id)
        item.preview=this.rescue?.delayedFinal('stt_'+id)
    },fast?fastPreviewMs:previewAfterMs)
    this.queue.set(id,item)
  }
  push(data:Buffer){
    if(this.closed||this.ending||!this.frames)return
    if(this.rescue?.active&&!this.rescue.available)return this.fail('stt_local_unavailable')
    this.rescue?.append(data)
    this.frames.push(data)
    this.rescue?.consumed()
  }
  finish(){
    if(this.closed||this.ending)return
    this.ending=true
    this.frames?.finish()
    if(!this.rescue?.active)this.proc.stdin.end()
  }
  metrics():Record<string,number[]|number|string>{
    return {...this.focus?.stats(),speechkitStrategy:'parallel-v1',speechkitFinalMs:this.delays,speechkitEndpointMs:this.pauses,
      speechkitCursorLagMs:this.cursorLag,speechkitEmpty:this.empty,speechkitUncertain:this.uncertain,
      ...(this.cursorOverruns.length?{speechkitCursorOverrunTurns:this.cursorOverruns}:{}),
      ...(this.lateTurns.length?{speechkitLateTurns:this.lateTurns,speechkitLateAcks:this.lateAcks,
        speechkitHandoffMs:this.handoffMs}:{}),
      ...this.rescue?.metrics(),...(this.readyMs!=null?{speechkitReadyMs:this.readyMs}:{}),
      ...(this.issue?{speechkitIssue:this.issue}:{})}
  }
  private fail(issue='stt_transport'){
    if(this.closed||this.rescue?.active&&this.rescue.available)return
    this.issue=issue
    // Keep the frame clock, unfinished utterance and current SIP channel.
    // Retire the only cloud stream before accepting any local completion.
    if(this.events&&this.rescue?.activate((id,text,raw)=>{
      if(!this.rescue?.available)return this.fail('stt_local_unavailable')
      this.events?.final(id,text,raw)
    })){
      this.closeCloud()
      return
    }
    this.close()
    if(this.events)this.events.error()
    else this.beforeMedia?.()
  }
  close(){
    this.focus?.close()
    if(this.closed)return
    this.closed=true
    this.rescue?.close()
    this.closeCloud()
  }
  private closeCloud(){
    clearTimeout(this.setupTimer)
    clearTimeout(this.ackWatch)
    if(!this.started)this.setup.reject(Error('speechkit_unavailable'))
    for(const entry of this.queue.values()){
      clearTimeout(entry.timeout)
      clearTimeout(entry.previewTimer)
    }
    this.queue.clear()
    this.proc.stdin.destroy()
    if(this.proc.exitCode===null&&!this.proc.killed)this.proc.kill()
  }
}

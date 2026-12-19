import {fork,type ChildProcess} from 'node:child_process'
import {existsSync} from 'node:fs'
import {join} from 'node:path'

const worker=join(import.meta.dirname,'speaker-worker.ts')
const weights=join(import.meta.dirname,'../.runtime/speakers/wespeaker_en_voxceleb_resnet34_LM.onnx')
type Part={
  data:Buffer,used:number,last:number,loud:number,peaks:number,guarded:boolean,voiced:boolean,
  accepted:boolean,ended:boolean,checked:number,score?:number,scoreLength:number,
  announce:()=>void,startedInPlayback:boolean,continuation:boolean,audible:number,lastSound?:number
}
type Request={part:Part,amount:number,sent:number,timer:NodeJS.Timeout}
type Verdict='allow'|'background'|'uncertain'
const limit=2400*8

// The recognizer keeps its original sample clock. Speaker verification runs
// in parallel and gates turn-taking only. It never authenticates a person.
export class SpeakerFocus {
  private child?:ChildProcess
  private ready=false
  private refs=0
  private index=0
  private pending=new Map<number,Request>()
  private parts=new Map<string,Part>()
  private waits:number[]=[]
  private skipped=0
  private uncertain=0
  private lastVerifiedEnd?:number
  private tailChecks=0
  private continuations=0
  private degraded=false
  private ended=false
  private prepared=Promise.withResolvers<void>()

  async prepare(){
    if(!existsSync(weights)||this.ended){this.degraded=true;return}
    const timer=setTimeout(()=>this.fail(),3500)
    try{
      const child=this.child=fork(worker,[],{
        execArgv:[],serialization:'advanced',stdio:['ignore','ignore','ignore','ipc'],
        env:{PATH:process.env.PATH,OMP_NUM_THREADS:'1',LANG:'en_US.UTF-8'}
      })
      child.on('error',()=>this.fail())
      child.once('close',()=>this.fail())
      child.on('message',(m:{ready?:boolean,serial:number,similarity:number|null,refs:number})=>{
        if(this.ended||this.degraded)return
        if(m.ready){this.ready=true;this.prepared.resolve();return}
        const request=this.pending.get(m.serial)
        if(!request)return
        this.pending.delete(m.serial)
        clearTimeout(request.timer)
        this.refs=m.refs
        const {part,amount,sent}=request
        this.waits.push(Math.round(performance.now()-sent))
        if(!Number.isFinite(m.similarity)||amount<part.scoreLength)return
        part.score=m.similarity!
        part.scoreLength=amount
        this.accept(part)
      })
      await this.prepared.promise
    }catch{this.fail()}finally{clearTimeout(timer)}
  }
  private fail(){
    if(this.ended||this.degraded)return
    this.degraded=true
    this.ready=false
    this.prepared.resolve()
    for(const request of this.pending.values())clearTimeout(request.timer)
    this.pending.clear()
    this.child?.kill()
    // Continue local VAD even if the native addon or model is unavailable.
    for(const part of this.parts.values())this.accept(part)
  }
  private submit(part:Part,enroll=false){
    if(!this.ready||this.ended||!this.child?.connected||part.last<2400)return
    if(!enroll&&(!this.refs||part.last<=part.checked))return
    if(this.pending.size>=8)return this.fail()
    const amount=part.last
    const serial=++this.index
    const timer=setTimeout(()=>this.fail(),800)
    this.pending.set(serial,{part,amount,sent:performance.now(),timer})
    part.checked=amount
    try{this.child.send({serial,enroll,pcm:part.data.subarray(0,amount)},error=>{if(error)this.fail()})}
    catch{this.fail()}
  }
  begin(id:string,guarded:boolean,announce:()=>void,timing?:{onset:number,playing:boolean}){
    const gap=timing&&this.lastVerifiedEnd!==undefined?timing.onset-this.lastVerifiedEnd:Infinity
    this.lastVerifiedEnd=undefined
    this.parts.set(id,{data:Buffer.alloc(limit),used:0,last:0,loud:0,peaks:0,guarded,voiced:false,
      startedInPlayback:!!timing?.playing,continuation:!timing?.playing&&gap>=0&&gap<=800,audible:0,
      accepted:false,ended:false,checked:0,scoreLength:0,announce})
  }
  guard(id:string){
    const part=this.parts.get(id)
    if(part&&!part.accepted)part.guarded=true
  }
  // Only an explicit transfer starts a new enrolment. A louder interruption
  // or an uncertain match on its own must never replace a reference voice.
  handoff(){
    this.lastVerifiedEnd=undefined
    if(!this.ready||this.ended||!this.child?.connected)return
    for(const request of this.pending.values())clearTimeout(request.timer)
    this.pending.clear()
    this.refs=0
    try{this.child.send({reset:true},error=>{if(error)this.fail()})}
    catch{this.fail()}
  }
  observe(id:string,chunk:Buffer,audible:boolean,loud:boolean,peak:boolean,playing?:boolean){
    const part=this.parts.get(id)
    if(!part||part.used>=limit)return
    // A soft echo can start a VAD span during playback. When a strong
    // response follows a distinct quiet pause *after* playback, verify
    // this voice separately. Never edit the PCM, VAD or ASR timeline.
    if(part.startedInPlayback&&playing===false&&this.ready&&this.refs===2&&
       !part.accepted&&!part.voiced&&part.loud<3&&part.last&&part.used-part.last>=200*8&&audible){
      for(const [key,request] of this.pending)if(request.part===part){
        clearTimeout(request.timer)
        this.pending.delete(key)
      }
      part.data.fill(0)
      part.startedInPlayback=false
      part.used=part.last=part.checked=part.scoreLength=part.loud=part.peaks=part.audible=0
      part.score=undefined
      this.tailChecks++
    }
    part.used+=chunk.copy(part.data,part.used)
    if(audible){part.last=part.used;part.audible++}
    if(loud)part.loud++
    if(peak)part.peaks++
    // Match again on a longer phrase if the quick check was inconclusive.
    // Also use the end of the phrase during the normal endpointing pause.
    const ms=part.used/8
    if(this.refs&&(!part.accepted||!part.guarded)&&(
        ms===400||ms===440&&part.guarded||ms===800||ms===1600||
        part.used===limit||part.used-part.last===1600))this.submit(part)
    this.accept(part)
  }
  sustained(id:string){
    const part=this.parts.get(id)
    if(part){part.voiced=true;this.accept(part)}
  }
  private accept(part:Part){
    if(part.ended||part.accepted||this.ended)return
    // With two consistent reference turns and a clear match we can count
    // voiced frames across a short syllable break (400 ms instead of 280).
    // The same minimum counts and loud peaks still apply. No level-only
    // shortcut is available when the speaker is unknown.
    const matched=this.ready&&this.refs===2&&part.scoreLength>=2400&&
      (part.score??0)>=.30&&part.loud>=9&&part.peaks>=3
    if(!part.voiced&&!(matched&&part.guarded&&part.used<=4000))return
    // Clicks, breaths and short bursts must not take over a response even
    // before we have a clean reference. Require actual voiced frames.
    if(part.guarded&&(part.last<2400||part.loud<12&&!matched))return
    if(this.ready&&this.refs){
      if(part.score===undefined)return
      const threshold=part.scoreLength<3200 ? .30 : .25
      if(part.score<threshold)return
    }
    part.accepted=true
    part.announce()
  }
  boundary(id:string,lastSound?:number){
    const part=this.parts.get(id)
    if(part){
      if(!part.accepted)this.submit(part)
      part.lastSound=lastSound
      part.ended=true
    }
  }
  final(id:string,hasText:boolean,priority=false):Verdict{
    const part=this.parts.get(id)
    if(!part)return 'allow'
    this.parts.delete(id)
    const {guarded,score,accepted,scoreLength}=part
    let result:Verdict='allow'
    if(!this.ended&&hasText&&!priority&&!accepted){
      // A low score on a long fragment is more useful than one syllable.
      // Short replies when listening remain eligible. During playback,
      // ambiguous words must not destroy the current answer.
      if(this.ready&&this.refs===2&&scoreLength>=6400&&score!==undefined&&score<.20)result='background'
      else if(guarded&&(part.loud<9||part.last<2400||this.ready&&this.refs>0&&(score===undefined||score<.25))){
        // A quiet continuation may have started while an answer was
        // pending but before any playback. Require the previous verified
        // caller, a fresh independent match and a nonempty final. This
        // path never authorizes an early cut on a noise or a live overlap.
        if(part.continuation&&this.ready&&this.refs===2&&scoreLength>=400*8&&
           (score??0)>=.30&&part.audible>=12&&part.peaks>0)this.continuations++
        else result='uncertain'
      }
    }
    if(result==='allow'&&hasText&&!priority&&this.ready&&this.refs===2&&
       part.voiced&&part.loud>=12&&scoreLength>=400*8&&(score??0)>=.30)
      this.lastVerifiedEnd=part.lastSound
    if(result==='background')this.skipped++
    if(result==='uncertain')this.uncertain++
    if(result==='allow'&&hasText&&!priority&&!guarded&&part.voiced&&part.loud>=18&&part.last>=7200&&this.refs<2)
      this.submit(part,true)
    part.ended=true
    part.data.fill(0)
    return result
  }
  stats(){
    return {speakerRefs:this.refs,speakerMode:this.degraded?'level':'local',speakerRejected:this.skipped,
      ...(this.tailChecks?{speakerTailChecks:this.tailChecks}:{}),
      ...(this.continuations?{speakerContinuations:this.continuations}:{}),
      speakerUncertain:this.uncertain,speakerCheckMs:this.waits}
  }
  close(){
    if(this.ended)return
    this.ended=true
    this.prepared.resolve()
    for(const request of this.pending.values())clearTimeout(request.timer)
    this.pending.clear()
    for(const p of this.parts.values())p.data.fill(0)
    this.parts.clear()
    this.child?.kill()
  }
}

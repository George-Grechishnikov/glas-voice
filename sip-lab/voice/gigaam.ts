import {spawn} from 'node:child_process'
import {existsSync,lstatSync} from 'node:fs'
import {join} from 'node:path'
import {createInterface} from 'node:readline'
import {SpeechFrames,type SpeechEvents,type SttPort} from './speechkit.ts'
import type {SpeakerFocus} from './speaker-focus.ts'

const root=join(import.meta.dirname,'../.runtime/gigaam')
const python=join(root,'venv/bin/python')
const worker=join(import.meta.dirname,'gigaam_stream.py')
const assets={'v4_rnnt.ckpt':486368170,'v4_rnnt_raw_tokenizer.model':15374,'v4_rnnt_e2e_tokenizer.model':14686}

// Dashboard checks never load the model or start a process.
export function gigaamConfigured(){
  return existsSync(worker)&&existsSync(python)&&
    Object.entries(assets).every(([name,size])=>{
      const s=lstatSync(join(root,'models',name),{throwIfNoEntry:false})
      return s?.isFile()&&s.nlink===1&&s.uid===process.getuid?.()&&!(s.mode&0o077)&&s.size===size
    })
}

export function launchGigaAMWorker(standby=false){
  return spawn(python,['-IB',worker,...(standby?['--standby']:[])],{
    stdio:['pipe','pipe','ignore'],cwd:root,
    env:{PATH:'/usr/bin:/bin:/opt/homebrew/bin',HOME:root,LANG:'en_US.UTF-8',
      GLAS_GIGA_CUDA:process.env.GLAS_GIGA_CUDA==='1'?'1':'0'}
  })
}

type Pending={start:number,timer:NodeJS.Timeout}
type Events=SpeechEvents & {hypothesis?:(id:string,raw:string)=>void}

export class GigaAM implements SttPort {
  focus?:SpeakerFocus
  private proc:ReturnType<typeof launchGigaAMWorker>
  private launched=performance.now()
  private readyMs?:number
  private setup=Promise.withResolvers<void>()
  private timer=setTimeout(()=>this.fail('gigaam_preflight_timeout'),20_000)
  private closed=false
  private ending=false
  private events?:Events
  private beforeMedia?:()=>void
  private frames?:SpeechFrames
  private queue=new Map<number,Pending>()
  private delays:number[]=[]
  private pauses:number[]=[]
  private empty=0
  private issue=''

  constructor(launch=launchGigaAMWorker){
    this.proc=launch()
    this.proc.on('error',()=>this.fail())
    this.proc.stdin.on('error',()=>this.fail())
    const input=createInterface({input:this.proc.stdout})
    input.on('error',()=>this.fail())
    input.on('line',line=>{
      if(this.closed)return
      try{
        const e=JSON.parse(line)
        if(e.ready===true&&this.readyMs===undefined){
          clearTimeout(this.timer)
          this.readyMs=Math.round(performance.now()-this.launched)
          return this.setup.resolve()
        }
        const item=this.queue.get(e.eou)
        if(!item||this.queue.keys().next().value!==e.eou||!this.events||
           typeof e.text!=='string'||e.text.length>8192||typeof e.raw!=='string'||e.raw.length>8192)
          return this.fail('gigaam_protocol')
        clearTimeout(item.timer)
        this.queue.delete(e.eou)
        this.delays.push(Math.round(performance.now()-item.start))
        const id='stt_'+e.eou,text=e.text.trim()
        if(!text)this.empty++
        this.events.hypothesis?.(id,e.raw)
        this.events.final(id,text,e.raw)
      }catch{this.fail('gigaam_protocol')}
    })
    this.proc.on('close',code=>{
      if(this.closed)return
      if(!this.ending||code!==0||this.queue.size)this.fail()
      else this.close()
    })
  }
  get alive(){return !this.closed&&!this.ending&&this.readyMs!==undefined&&this.proc.exitCode===null}
  async prepare(){
    await Promise.all([this.setup.promise,this.focus?.prepare()])
    if(!this.alive)throw Error('gigaam_unavailable')
  }
  onUnavailable(callback:()=>void){
    this.beforeMedia=callback
    if(this.closed)callback()
  }
  listen(events:Events){
    this.beforeMedia=undefined
    if(!this.alive||this.frames)return events.error()
    this.events=events
    // Keep only SpeechFrames' pre-roll while idle. Its start callback can
    // fall in the second 20 ms half of a yet unpublished 40 ms packet.
    let active=false,through=0,tail=Buffer.alloc(0)
    this.frames=new SpeechFrames(m=>{
      if('audio' in m){
        through+=Buffer.byteLength(m.audio,'base64')/2
        if(!active){
          tail=Buffer.concat([tail,Buffer.from(m.audio,'base64')]).subarray(-120*16)
          return
        }
      }else if('eou' in m){
        active=false
        if(this.closed)return
        this.queue.set(m.eou,{start:performance.now(),
          timer:setTimeout(()=>this.fail('gigaam_final_timeout'),2500)})
      }
      this.send(m)
    },{
      start:(id,offset,onset)=>{
        active=true
        const samples=through-offset*8
        // The previous turn already consumed its trailing silence. An
        // immediate restart can have less than 120 ms (or none) left.
        if(samples>0&&tail.length)this.send({audio:tail.subarray(-samples*2).toString('base64')})
        tail=Buffer.alloc(0)
        events.start(id,offset,onset)
      },
      frame:events.frame,confirmed:events.confirmed,
      stop:(id,offset,last)=>{
        this.pauses.push(Math.round(offset-last))
        events.stop(id,offset,last)
      }
    })
  }
  private send(message:object){
    if(this.closed)return
    if(this.proc.stdin.writableLength>32000)return this.fail('gigaam_overrun')
    this.proc.stdin.write(JSON.stringify(message)+'\n')
  }
  push(audio:Buffer){
    if(!this.closed&&!this.ending)this.frames?.push(audio)
  }
  finish(){
    if(this.closed||this.ending)return
    this.ending=true
    this.frames?.finish()
    this.proc.stdin.end()
  }
  metrics():Record<string,number[]|string|number>{
    return {...this.focus?.stats(),gigaamFinalMs:this.delays,gigaamEndpointMs:this.pauses,
      gigaamEmpty:this.empty,...(this.readyMs===undefined?{}:{gigaamReadyMs:this.readyMs}),
      ...(this.issue?{gigaamIssue:this.issue}:{})}
  }
  private fail(issue='gigaam_transport'){
    if(this.closed)return
    this.issue=issue
    this.close()
    if(this.events)this.events.error()
    else this.beforeMedia?.()
  }
  close(){
    if(this.closed)return
    this.closed=true
    this.focus?.close()
    clearTimeout(this.timer)
    // prepare() validates alive after the wait, including cancellation
    // before prepare() is called.
    this.setup.resolve()
    for(const entry of this.queue.values())clearTimeout(entry.timer)
    this.queue.clear()
    this.proc.stdin.destroy()
    if(this.proc.exitCode===null&&!this.proc.killed)this.proc.kill()
  }
}

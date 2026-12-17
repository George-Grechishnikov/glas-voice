import {spawn} from 'node:child_process'
import {createInterface} from 'node:readline'
import {join} from 'node:path'
import {homedir} from 'node:os'
import {createHash} from 'node:crypto'
import {existsSync, lstatSync, readFileSync} from 'node:fs'
import {botName, fixedPhrases, hello, profileName} from './local-profile.ts'
import {pcma} from './pcma.ts'
import {localSpeech,localTempo} from './tempo.ts'
export {hello} from './local-profile.ts'

const local=join(import.meta.dirname,'../.runtime/omnivoice')
const profilePath=join(local,'profile.json')
const snapshot='c5fdb5ccb189668d56333f77ba2629f4cd7535f4'
const digest=(bytes:string|Buffer)=>createHash('sha256').update(bytes).digest('hex')
// Preserve 80 ms before the first active frame, except for up to 40 ms
// of near silence. Never trim pauses inside a phrase or the end of a word.
export function trimLead(data:Buffer){
  const frame=80 // 10 ms PCMA
  for(let offset=0;offset+frame<=Math.min(data.length,8000);offset+=frame){
    let sum=0
    for(let i=offset;i<offset+frame;i++)sum+=pcma[data[i]]**2
    if(sum>frame*32768**2*10**(-48/10)){
      const start=Math.max(0,offset-8*frame)
      let cut=start
      while(cut<offset-4*frame){
        let energy=0
        for(let i=cut;i<cut+frame;i++)energy+=pcma[data[i]]**2
        if(energy>=frame*32768**2*1e-6)break
        cut+=frame
      }
      return data.subarray(cut)
    }
  }
  return data
}
function privateFile(file:string, limit:number){
  const stat=lstatSync(file)
  if(!stat.isFile()||stat.uid!==process.getuid?.()||(stat.mode&0o077)||stat.size>limit)throw Error('omni_permissions')
  return readFileSync(file)
}
// No model loading, network, or audio processing in a dashboard poll.
export function omniConfigured(){
  try{
    const profile=JSON.parse(privateFile(profilePath,16_384).toString())
    return profile.name===profileName&&profile.botName===botName&&typeof profile.transcript==='string'&&!!profile.transcript.trim()&&
      existsSync(profile.source)&&existsSync(join(homedir(),'Library/Application Support/VoiceStudio/runtime/project/.venv/bin/python'))&&
      existsSync(join(homedir(),'.cache/huggingface/hub/models--k2-fsa--OmniVoice/snapshots',snapshot,'model.safetensors'))
  }catch{return false}
}
export const cachePath=join(local,'local-phrases.json')
export function cacheVersion(engine:string){
  return digest(JSON.stringify([snapshot,engine,digest(privateFile(profilePath,16_384)),fixedPhrases,
    ...['omnivoice.py','local_inference.py','local-prepare.ts'].map(f=>digest(readFileSync(join(import.meta.dirname,f))))]))
}
export function readPhraseBank(engine:string){
  const bank=new Map<string,Buffer>()
  try{
    const doc=JSON.parse(privateFile(cachePath,4_000_000).toString())
    if(doc.version!==cacheVersion(engine))return bank
    for(const text of fixedPhrases){
      const clip=doc.clips?.[digest(text)]
      if(!clip||typeof clip.audio!=='string')continue
      const data=Buffer.from(clip.audio,'base64')
      if(data.length>=1200&&data.length<=240000&&digest(data)===clip.sha256)bank.set(text,data)
    }
  }catch{ /* The optional bank is disposable. Dynamic synthesis still works. */ }
  return bank
}
type Log = (event:string,data?:Record<string,string|number>)=>void
type Pending = {id:number,resolve:(b:Buffer)=>void,reject:(err:Error)=>void,timer:NodeJS.Timeout,cancelled?:boolean}

// Own one local model per call. Only one utterance can be in Python at a time.
// The interpreter never receives the caller's audio, credentials or conversation history.
export class OmniVoice {
  private proc = spawn('python3',['-B',join(import.meta.dirname,'omnivoice.py'),'--worker'],{
    stdio:['pipe','pipe','ignore'],env:{PATH:process.env.PATH,HOME:process.env.HOME,LANG:'en_US.UTF-8',PYTHONUTF8:'1'}
  })
  private task?:Pending
  private next=0
  private stopped=false
  private log:Log
  private ready:Promise<Buffer>
  private queue:Promise<unknown>=Promise.resolve()
  greeting=Buffer.alloc(0) as Buffer
  private cached=new Map<string,Buffer>()
  private start=performance.now()
  engine='torch'
  warmupMs=0
  hits=0
  timings:number[]=[]

  // The offline bank builder always gets original-speed audio. Transform
  // once at playback, including the greeting and uncached replies.
  readonly tempo:number
  static forCall(log:Log){return new OmniVoice(log,'call')}
  private playback(data:Buffer){
    const raw=trimLead(data)
    return this.tempo===1?Buffer.from(raw):localSpeech(raw)
  }
  constructor(log:Log,mode:'original'|'call'='original') {
    this.tempo=mode==='call'?localTempo:1
    this.log=log
    this.ready=this.awaitAudio(0,55_000)
    const input=createInterface({input:this.proc.stdout!})
    input.on('line',line=>{
      const task=this.task
      if(!task||this.stopped)return
      try {
        const e=JSON.parse(line)
        if(task.id===0 && e.ready===true) {
          this.engine=e.engine==='mlx'?'mlx':'torch'
          return this.complete(Buffer.alloc(0))
        }
        if(e.id!==task.id||!task.id)throw Error()
        if(task.cancelled)return this.complete(Buffer.alloc(0))
        if(typeof e.audio!=='string')throw Error()
        const data=Buffer.from(e.audio,'base64')
        if(data.length<1200 || data.length>8000*30)throw Error()
        if(this.alive)this.timings.push(Number(e.ms))
        const speech=this.playback(data)
        log('omni_audio',{id:task.id,synthesis_ms:Number(e.ms),duration_ms:Math.round(speech.length/8)})
        this.complete(speech)
      } catch {this.close('omni_protocol')}
    })
    this.proc.stdin!.on('error',()=>this.close('omni_pipe'))
    this.proc.on('error',()=>this.close('omni_spawn'))
    this.proc.on('exit',()=>this.close('omni_exit'))
  }
  private awaitAudio(id:number,timeout:number) {
    return new Promise<Buffer>((resolve,reject)=>{
      if(this.stopped || this.task)return reject(Error('omni_unavailable'))
      const timer=setTimeout(()=>this.close('omni_timeout'),timeout)
      this.task={id,resolve,reject,timer}
    })
  }
  private complete(data:Buffer) {
    const current=this.task!
    clearTimeout(current.timer)
    this.task=undefined
    current.resolve(data)
  }
  async prepare(useCache=true) {
    await this.ready
    if(useCache)this.cached=readPhraseBank(this.engine)
    this.greeting=await this.render(hello,()=>true,16)
    this.warmupMs=Math.round(performance.now()-this.start)
    this.hits=0
    this.log('omni_ready',{engine:this.engine,warmup_ms:this.warmupMs,cached:this.cached.size,tempo:this.tempo})
  }
  get alive(){return !this.stopped && this.greeting.length>0}
  cancelPending(){
    const task=this.task
    if(!task?.id||task.cancelled||this.stopped)return
    task.cancelled=true
    this.proc.stdin!.write(JSON.stringify({cancel:task.id})+'\n')
  }
  async render(text:string,current:()=>boolean,steps=8) {
    // Callers sequence phrases within a turn. A new turn may hit the bank
    // while the previous, cancelled GPU pass is still unwinding.
    if(!current())return Buffer.alloc(0)
    if(this.stopped || !text || text.length>250)throw Error('omni_input')
    const hit=this.cached.get(text)
    if(hit){
      this.hits++
      const audio=this.playback(hit)
      this.log('omni_cache_hit',{duration_ms:Math.round(audio.length/8)})
      return audio
    }
    const job=this.queue.then(async()=>{
      if(!current())return Buffer.alloc(0)
      if(this.stopped)throw Error('omni_closed')
      const id=++this.next
      const result=this.awaitAudio(id,18_000)
      this.proc.stdin!.write(JSON.stringify({id,text,steps})+'\n')
      const data=await result
      if(current())return data
      data.fill(0)
      return Buffer.alloc(0)
    })
    this.queue=job.catch(()=>{})
    return job
  }
  close(code='omni_closed') {
    if(this.stopped)return
    this.stopped=true
    for(const data of this.cached.values())data.fill(0)
    this.cached.clear()
    this.greeting.fill(0)
    if(this.task) {
      clearTimeout(this.task.timer)
      this.task.reject(Error(code))
      this.task=undefined
    }
    this.proc.stdin?.destroy()
    this.proc.stdout?.destroy()
    if(this.proc.exitCode===null)this.proc.kill()
  }
}

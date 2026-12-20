import {spawn} from 'node:child_process'
import {createInterface} from 'node:readline'
import {join} from 'node:path'
import {homedir} from 'node:os'
import {createHash} from 'node:crypto'
import {existsSync, lstatSync, readFileSync, realpathSync} from 'node:fs'
import {fixedPhrasesFor, helloFor, initialPhrases, profileName, spokenName, voiceLabels, type LocalVoice} from './local-profile.ts'
import {hasSound,pcma} from './pcma.ts'
import {localSpeech,localTempo,softenRoomTone} from './tempo.ts'
export {hello} from './local-profile.ts'

const local=join(import.meta.dirname,'../.runtime/omnivoice')
const cuda=process.platform==='linux'
const cudaPython=join(local,'venv/bin/python')
const cudaWorker=join(import.meta.dirname,'omnivoice_cuda.py')
const directories={omni:local,eva:join(local,'eva')}
const profilePath=(voice:LocalVoice)=>join(directories[voice],'profile.json')
const snapshot='c5fdb5ccb189668d56333f77ba2629f4cd7535f4'
const digest=(bytes:string|Buffer)=>createHash('sha256').update(bytes).digest('hex')
// Preserve 80 ms before the first active frame, except for up to 40 ms
// of near silence. Never trim pauses inside a phrase or the end of a word.
export function trimLead(data:Buffer){
  const frame=80 // 10 ms PCMA
  // An isolated tick before a long stretch of digital quiet is not a
  // syllable. Ignore it only if the next 200 ms stay below -50 dBFS.
  // Once continuous activity starts, do not inspect or cut inside speech.
  const power=(at:number)=>{
    let energy=0
    for(let i=at;i<at+frame;i++)energy+=pcma[data[i]]**2
    return energy/(frame*32768**2)
  }
  // An otherwise valid clip can cross the old one-second search limit
  // during its leading silence. Look ahead, still remove at most one second.
  const maxCut=8000
  for(let offset=0;offset+frame<=Math.min(data.length,maxCut+20*frame);offset+=frame){
    const level=power(offset)
    if(level>10**(-48/10)){
      if(offset<40*8&&level<10**(-44/10)&&offset+21*frame<=data.length){
        let quiet=true
        for(let i=1;i<=20;i++)if(power(offset+i*frame)>1e-5){quiet=false;break}
        if(quiet)continue
      }
      const start=Math.max(0,offset-8*frame)
      let cut=start
      while(cut<offset-4*frame){
        let energy=0
        for(let i=cut;i<cut+frame;i++)energy+=pcma[data[i]]**2
        if(energy>=frame*32768**2*1e-6)break
        cut+=frame
      }
      return data.subarray(Math.min(cut,maxCut))
    }
  }
  return data
}

// Some clips start with a long, low breath followed by a distinct quiet
// gap. Only shorten that prefix on the primary phone voice. Stop inspecting
// at the first audible frame. Keep the entire gap and any soft consonant
// leading into speech. A continuous or ambiguous onset stays intact.
export function shortenPhoneLead(data:Buffer){
  const frame=80 // 10 ms PCMA
  const quietPower=frame*32768**2*10**(-54/10)
  let breath=0,gap=0
  for(let at=0;at+frame<=Math.min(data.length,8000);at+=frame){
    const block=data.subarray(at,at+frame)
    if(hasSound(block))return data
    let power=0
    for(const sample of block)power+=pcma[sample]**2
    if(power>=quietPower){
      breath++
      gap=0
    }else if(breath&&++gap===6){
      const start=at+frame-gap*frame
      if(breath<16||start<20*frame)return data
      // Require actual speech on the other side of the gap.
      for(let next=at+frame;next+frame<=Math.min(data.length,at+13*frame);next+=frame)
        if(hasSound(data.subarray(next,next+frame)))return data.subarray(start)
      return data
    }
  }
  return data
}

function checkPrivateFile(file:string, limit:number){
  const stat=lstatSync(file)
  if(!stat.isFile()||stat.nlink!==1||stat.uid!==process.getuid?.()||(stat.mode&0o077)||!stat.size||stat.size>limit)throw Error('omni_permissions')
}
function privateFile(file:string, limit:number){
  checkPrivateFile(file,limit)
  return readFileSync(file)
}
// No model loading, network, or audio processing in a dashboard poll.
export function omniConfigured(voice:LocalVoice='omni'){
  try{
    if(voice!=='omni'&&voice!=='eva')return false
    const directory=directories[voice]
    if(!lstatSync(directory).isDirectory())return false
    const profile=JSON.parse(privateFile(profilePath(voice),16_384).toString())
    if(profile.name!==(voice==='eva'?voiceLabels.eva:profileName)||profile.botName!==spokenName(voice))return false
    if(voice==='eva'){
      if(profile.local_audition_only!==true||profile.source!==join(realpathSync(directory),'reference.wav'))return false
      checkPrivateFile(profile.source,2_000_000)
    }else if(!lstatSync(profile.source).isFile())return false
    return typeof profile.transcript==='string'&&!!profile.transcript.trim()&&/^[a-f0-9]{64}$/.test(profile.sha256)&&
      Number.isInteger(profile.seed)&&Number.isFinite(profile.guidance)&&
      (cuda
        ? [cudaPython,cudaWorker,join(local,'model.sha256'),join(local,'model/model.safetensors'),
           join(local,'model/audio_tokenizer/model.safetensors')].every(f=>existsSync(f))
        : existsSync(join(homedir(),'Library/Application Support/VoiceStudio/runtime/project/.venv/bin/python'))&&
          existsSync(join(homedir(),'.cache/huggingface/hub/models--k2-fsa--OmniVoice/snapshots',snapshot,'model.safetensors')))
  }catch{return false}
}
export const cachePathFor=(voice:LocalVoice)=>join(directories[voice],voice==='eva'?'eva-phrases.json':'local-phrases.json')
export const cachePath=cachePathFor('omni')
const synthesisFiles=()=>['omnivoice.py','local_inference.py',...(cuda?['omnivoice_cuda.py']:[])]
  .map(f=>digest(readFileSync(join(import.meta.dirname,f))))
function bankVersion(engine:string,voice:LocalVoice,builder:string){
  // The text is already part of each key. Adding another approved line
  // must not invalidate unrelated clips of the same model and speaker.
  return digest(JSON.stringify(['pcma-v3',voice,snapshot,engine,digest(privateFile(profilePath(voice),16_384)),
    ...synthesisFiles(),builder]))
}
export function cacheVersion(engine:string,voice:LocalVoice='omni'){
  return bankVersion(engine,voice,digest(readFileSync(join(import.meta.dirname,'local-prepare.ts'))))
}
export function compatibleBank(version:unknown,engine:string,voice:LocalVoice){
  // Both earlier generators used the same PCMA and voice settings.
  // Only selection of optional clips changed. Recompute the full bank
  // fingerprint against today's profile and model before any reuse.
  return version===cacheVersion(engine,voice)||
    version===bankVersion(engine,voice,'461a5a1405490f8c097e2c516434cd22dfc7df0334408ea9d44e01128ab8373b')||
    version===bankVersion(engine,voice,'c24a82992ad07be24d66dd5faa1eae5c76cc7ef642d4efdb4e4290ee47e602fe')
}
function initialCacheVersion(engine:string){
  // SHA256 of the previous local-prepare.ts only, never a user's bank.
  // Recreate the old digest with the *current* profile and model files.
  const builder='7a0d982859d2fff3176106949f7c2bfaaa6feffc8e88b7dd9fb0a2b29f0793e7'
  return digest(JSON.stringify([snapshot,engine,digest(privateFile(profilePath('omni'),16_384)),initialPhrases,
    ...synthesisFiles(),builder]))
}
export function readPhraseBank(engine:string,path?:string,voice:LocalVoice='omni'){
  const bank=new Map<string,Buffer>()
  try{
    const doc=JSON.parse(privateFile(path??cachePathFor(voice),4_000_000).toString())
    const allowed=compatibleBank(doc.version,engine,voice)?fixedPhrasesFor(voice):
      voice==='omni'&&doc.version===initialCacheVersion(engine)?initialPhrases:[]
    for(const text of allowed){
      const clip=doc.clips?.[digest(text)]
      if(!clip||typeof clip.audio!=='string'||clip.audio.length>320000)continue
      const data=Buffer.from(clip.audio,'base64')
      if(data.length>=1200&&data.length<=240000&&data.toString('base64')===clip.audio&&
        digest(data)===clip.sha256&&hasSound(data))bank.set(text,data)
    }
  }catch{ /* The optional bank is disposable. Dynamic synthesis still works. */ }
  return bank
}
type Log = (event:string,data?:Record<string,string|number>)=>void
type Pending = {id:number,resolve:(b:Buffer)=>void,reject:(err:Error)=>void,timer:NodeJS.Timeout,cancelled?:boolean}

// Own one local model per call. Only one utterance can be in Python at a time.
// The interpreter never receives the caller's audio, credentials or conversation history.
export class OmniVoice {
  private proc:ReturnType<typeof spawn>
  readonly voice:LocalVoice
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

  // Both the greeting and uncached replies use the same playback speed.
  readonly tempo:1|1.05
  static forCall(log:Log,voice:LocalVoice='omni'){return new OmniVoice(log,'call',voice)}
  private soften=false
  private readonly phoneLead:boolean
  private playback(data:Buffer){
    const raw=trimLead(data)
    return this.soften?softenRoomTone(raw):localSpeech(this.phoneLead?shortenPhoneLead(raw):raw,this.tempo)
  }
  constructor(log:Log,mode:'original'|'call'='original',voice:LocalVoice='omni') {
    if(!omniConfigured(voice))throw Error('omni_unavailable')
    this.voice=voice
    const flags=cuda?['-IB',cudaWorker]:['-B',join(import.meta.dirname,'omnivoice.py'),'--worker']
    this.proc=spawn(cuda?cudaPython:'python3',[...flags,'--voice',voice],{
      stdio:['pipe','pipe','ignore'],env:{PATH:process.env.PATH,HOME:process.env.HOME,LANG:'en_US.UTF-8',PYTHONUTF8:'1'}
    })
    this.tempo=voice==='omni'&&mode==='call'?localTempo:1
    this.soften=voice==='eva'&&mode==='call'
    this.phoneLead=voice==='omni'&&mode==='call'
    this.log=log
    // Loading and validating a remote disk snapshot happens before dial.
    this.ready=this.awaitAudio(0,cuda?110_000:55_000)
    const input=createInterface({input:this.proc.stdout!})
    input.on('line',line=>{
      const task=this.task
      if(!task||this.stopped)return
      try {
        const e=JSON.parse(line)
        if(task.id===0 && e.ready===true) {
          if(e.voice!==this.voice||(e.engine!=='mlx'&&e.engine!=='torch'))throw Error()
          this.engine=e.engine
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
    // Both the file and its fingerprint are specific to this voice.
    this.cached=useCache?readPhraseBank(this.engine,undefined,this.voice):new Map()
    this.greeting=await this.render(helloFor(this.voice),()=>true,this.voice==='eva'?24:16)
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
  async render(text:string,current:()=>boolean,steps=this.voice==='eva'?24:8) {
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

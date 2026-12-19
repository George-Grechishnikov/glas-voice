import {spawn, type ChildProcessByStdio} from 'node:child_process'
import {existsSync} from 'node:fs'
import {homedir} from 'node:os'
import {isAbsolute,join} from 'node:path'
import {createInterface} from 'node:readline'
import type {Readable,Writable} from 'node:stream'

const platform=join(import.meta.dirname,'../../platform')
const worker=join(import.meta.dirname,'local_stt.py')
function python(){
  return [process.env.GLAS_ASR_PYTHON,join(platform,'.runtime/asr/bin/python'),
    join(homedir(),'Library/Application Support/VoiceStudio/runtime/project/.venv/bin/python')]
    .find((f):f is string=>!!f&&isAbsolute(f)&&existsSync(f))
}

// The recognizer never receives credentials, a scenario, previous text or the voice profile.
// A stalled worker must not attribute a late result to a later utterance.
export class LocalStt {
  private proc?:ChildProcessByStdio<Writable,Readable,null>
  private setup?:ReturnType<typeof Promise.withResolvers<void>>
  private ready=false
  private closed=false
  private timer?:NodeJS.Timeout
  private pending?: (text:string)=>void
  private chain=Promise.resolve()
  static available(){
    return !!python()&&existsSync(worker)&&existsSync(join(platform,'scripts/recover.py'))&&
      ['config.json','weights.safetensors'].every(f=>existsSync(join(platform,'.runtime/whisper-turbo',f)))
  }

  async prepare(){
    if(this.closed)throw Error('local_stt_closed')
    if(this.setup)return this.setup.promise
    const interpreter=python()
    if(!interpreter||!LocalStt.available())throw Error('local_stt_unavailable')
    const proc=this.proc=spawn(interpreter,['-IB',worker],{
      stdio:['pipe','pipe','ignore'],env:{PATH:'/usr/bin:/bin:/opt/homebrew/bin',HOME:homedir(),
        LC_ALL:'en_US.UTF-8',HF_HUB_OFFLINE:'1',TRANSFORMERS_OFFLINE:'1',HF_HUB_DISABLE_TELEMETRY:'1'}
    })
    const init=this.setup=Promise.withResolvers<void>()
    this.timer=setTimeout(()=>this.close(),15_000)
    proc.once('error',()=>this.close())
    proc.once('close',()=>this.close())
    proc.stdin.on('error',()=>this.close())
    const input=createInterface({input:proc.stdout})
    input.on('error',()=>this.close())
    input.on('line',line=>{
      if(this.closed)return
      try{
        const event=JSON.parse(line)
        if(!this.ready&&event.ready===true){
          this.ready=true
          clearTimeout(this.timer)
          return init.resolve()
        }
        if(!this.pending||typeof event.text!=='string'||event.text.length>8192)return this.close()
        clearTimeout(this.timer)
        this.pending(event.text.trim())
        this.pending=undefined
      }catch{this.close()}
    })
    return init.promise
  }

  async transcribe(pcm:Buffer):Promise<string>{
    if(this.closed||!Buffer.isBuffer(pcm)||!pcm.length||pcm.length%2||pcm.length>30*8000*2)return ''
    const frame=Buffer.allocUnsafe(4+pcm.length)
    frame.writeUInt32LE(pcm.length)
    pcm.copy(frame,4)
    const result=this.chain.then(async()=>{
      if(this.closed)return ''
      await this.prepare()
      if(this.closed||!this.proc)return ''
      const proc=this.proc
      return new Promise<string>(resolve=>{
        this.pending=resolve
        this.timer=setTimeout(()=>this.close(),2500)
        proc.stdin.write(frame,err=>{if(err)this.close()})
      })
    }).catch(()=>{this.close();return ''})
    this.chain=result.then(()=>frame.fill(0)).then(()=>{})
    return result
  }

  close(){
    if(this.closed)return
    this.closed=true
    clearTimeout(this.timer)
    if(!this.ready)this.setup?.reject(Error('local_stt_unavailable'))
    this.pending?.('')
    this.pending=undefined
    this.proc?.stdin.destroy()
    if(this.proc?.exitCode===null)this.proc.kill()
  }
}

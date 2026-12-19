import {createInterface} from 'node:readline'
import {launchGigaAMWorker} from './gigaam.ts'
import type {LocalTranscript,Standby} from './stt-rescue.ts'

// One warm, private decoder per call. SpeechKit's SttRescue already owns the
// input clock, VAD, pre-roll and endpoints. Submit its exact PCM16 spans.
export class GigaAMStandby implements Standby {
  readonly predecodeDuringPause=true
  private proc?:ReturnType<typeof launchGigaAMWorker>
  private setup?:ReturnType<typeof Promise.withResolvers<void>>
  private ready=false
  private closed=false
  private timer?:NodeJS.Timeout
  private pending?:(result:LocalTranscript)=>void
  private serial=0
  private chain=Promise.resolve()

  get alive(){return this.ready&&!this.closed&&this.proc?.exitCode===null}

  async prepare(){
    if(this.closed)throw Error('gigaam_unavailable')
    if(!this.setup){
      const proc=this.proc=launchGigaAMWorker(true)
      const setup=this.setup=Promise.withResolvers<void>()
      this.timer=setTimeout(()=>this.close(),20_000)
      proc.once('error',()=>this.close())
      proc.once('close',()=>this.close())
      proc.stdin.on('error',()=>this.close())
      const input=createInterface({input:proc.stdout})
      input.on('error',()=>this.close())
      input.on('line',line=>{
        if(this.closed)return
        try{
          const event=JSON.parse(line)
          if(!this.ready&&event.ready===true&&event.standby===true){
            clearTimeout(this.timer)
            this.ready=true
            return setup.resolve()
          }
          if(!this.pending||event.eou!==this.serial||typeof event.text!=='string'||event.text.length>8192||
             typeof event.raw!=='string'||event.raw.length>8192)
            return this.close()
          clearTimeout(this.timer)
          this.pending({text:event.text.trim(),raw:event.raw.trim()})
          this.pending=undefined
        }catch{this.close()}
      })
    }
    await this.setup.promise
    if(!this.alive)throw Error('gigaam_unavailable')
  }

  async transcribe(pcm:Buffer):Promise<LocalTranscript>{
    if(this.closed||!Buffer.isBuffer(pcm)||!pcm.length||pcm.length%2||pcm.length>30*8000*2)return {text:''}
    // Speculative and final decoding may overlap. Only one span can own
    // the decoder, and a late reply must never supply another turn's text.
    const frame=Buffer.allocUnsafe(4+pcm.length)
    frame.writeUInt32LE(pcm.length)
    pcm.copy(frame,4)
    const result=this.chain.then(async()=>{
      await this.prepare()
      if(!this.alive||!this.proc)return {text:''}
      const proc=this.proc
      return new Promise<LocalTranscript>(resolve=>{
        this.pending=resolve
        this.serial++
        this.timer=setTimeout(()=>this.close(),2500)
        proc.stdin.write(frame,err=>{if(err)this.close()})
      })
    }).catch(()=>{this.close();return {text:''}})
    this.chain=result.then(()=>{frame.fill(0)})
    return result
  }

  close(){
    if(this.closed)return
    this.closed=true
    clearTimeout(this.timer)
    this.setup?.resolve()
    this.pending?.({text:''})
    this.pending=undefined
    this.proc?.stdin.destroy()
    if(this.proc?.exitCode===null&&!this.proc.killed)this.proc.kill()
  }
}

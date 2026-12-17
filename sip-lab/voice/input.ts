import {VADMode,VADEvent,type VAD} from '@ozymandiasthegreat/vad'
import {pcma,VoiceDetector} from './pcma.ts'

const FRAME=160 // 20 ms, PCMA at 8 kHz
const SILENCE=0xd5
const WINDOW=6
const RELEASE=11 // keep soft syllables after the last voiced frame
const EMPTY=Buffer.alloc(0)
const clamp=(n:number,lo:number,hi:number)=>Math.max(lo,Math.min(hi,n))

// Per call, upstream only. Never filter the evidence recording. Preserve
// the number of samples so Realtime VAD offsets still map to the original.
export class PhoneInput {
  private vad?:VAD
  private pcm=new Int16Array(FRAME)
  private partial=EMPTY
  private strict=false
  private history:{bytes:Buffer,level:number,voice:boolean,strict:boolean}[]=[]
  private hold=0
  private quietTail=0
  private afterPlayback=0
  private floor=-60
  private speech=-24
  private blocks=0
  private suppressed=0
  private onsets=0
  private fallback=false
  private closed=false

  constructor(){
    try{
      if(VoiceDetector)this.vad=new VoiceDetector(VADMode.AGGRESSIVE,8000)
    }catch{ /* level test and provider noise reduction still available */ }
    this.fallback=!this.vad
  }

  private decide(bytes:Buffer,playing:boolean,out:Buffer[]){
    let power=0
    for(let i=0;i<FRAME;i++){
      const v=pcma[bytes[i]]
      this.pcm[i]=v
      power+=v*v
    }
    const level=10*Math.log10(power/FRAME/32768**2)
    let voice=true
    if(this.vad){
      try{
        const result=this.vad.processFrame(this.pcm)
        if(result===VADEvent.ERROR)throw Error('vad_frame')
        voice=result===VADEvent.VOICE
      }catch{this.fallback=true;this.vad.destroy();this.vad=undefined}
    }
    // Learn the floor only outside speech. A long loud voice must not
    // permanently raise the threshold for subsequent quiet answers.
    if(!voice)this.floor+=(clamp(level,-72,-40)-this.floor)*(level<this.floor ? .12 : .025)
    const listen=clamp(Math.max(this.floor+11,this.speech-14),-40,-34)
    // Don't reclassify the tail of a weak sound as the caller's answer
    // just because Asterisk has acknowledged its last outgoing packet.
    const strict=playing||this.afterPlayback>0
    this.afterPlayback=playing?5:Math.max(0,this.afterPlayback-1)
    const threshold=listen+(strict?6:0)
    this.blocks++
    if(this.hold){
      if(voice&&level>=threshold-4){
        this.hold=RELEASE
        this.speech+=.035*(clamp(level,-36,-14)-this.speech)
      }else if(--this.hold===0)this.quietTail=13
      out.push(bytes)
      return
    }

    // A clear trailing silence can reach server VAD immediately. Don't
    // delay its end-of-turn deadline to refill the start-of-word buffer.
    if(this.quietTail>0&&level< -48){
      this.quietTail--
      out.push(Buffer.alloc(FRAME,SILENCE))
      this.suppressed+=FRAME
      return
    }
    this.quietTail=0
    this.history.push({bytes,level,voice,strict})
    // Re-evaluate the whole window when playback starts. A single click
    // plus the VAD's internal hangover cannot qualify as sustained speech.
    const count=this.history.slice(strict?-6:-5).filter(f=>f.voice&&f.level>=listen+(strict||f.strict?6:0)).length
    if(count>=(strict?4:3)){
      this.hold=RELEASE
      this.onsets++
      // Release the beginning of the word immediately, then stream live.
      for(const f of this.history)out.push(f.bytes)
      this.history=[]
    }else if(this.history.length>WINDOW){
      this.history.shift()
      out.push(Buffer.alloc(FRAME,SILENCE))
      this.suppressed+=FRAME
    }
  }

  push(chunk:Buffer,playing:boolean):Buffer{
    if(this.closed)throw Error('input_closed')
    if(!chunk.length)return EMPTY
    const data=this.partial.length?Buffer.concat([this.partial,chunk]):chunk
    const out:Buffer[]=[]
    let pos=0
    for(;pos+FRAME<=data.length;pos+=FRAME){
      this.decide(data.subarray(pos,pos+FRAME),playing||this.strict,out)
      this.strict=false
    }
    this.partial=pos===data.length?EMPTY:Buffer.from(data.subarray(pos))
    this.strict=this.partial.length>0&&(playing||this.strict)
    return out.length===0?EMPTY:out.length===1?out[0]:Buffer.concat(out)
  }

  finish():Buffer{
    if(this.closed)return EMPTY
    this.closed=true
    const tail=this.history.length*FRAME+this.partial.length
    const bytes=this.hold?this.partial:Buffer.alloc(tail,SILENCE)
    if(!this.hold)this.suppressed+=tail
    this.pcm.fill(0)
    this.partial=EMPTY
    this.history=[]
    this.vad?.destroy()
    return bytes
  }

  stats(){
    return {
      inputFilter:this.fallback?'level':'webrtc',inputFrames:this.blocks,
      inputSuppressedMs:this.suppressed/8,inputOnsets:this.onsets
    }
  }
}

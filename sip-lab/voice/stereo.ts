import {inputHoles} from './recording-holes.ts'
export {inputHoles} from './recording-holes.ts'
import { openSync, closeSync, writeFileSync, unlinkSync } from 'node:fs'
import {open,lstat,type FileHandle} from 'node:fs/promises'
import { VADMode, VADEvent } from '@ozymandiasthegreat/vad'
import { VoiceDetector, pcma as table } from './pcma.ts'
const RATE = 8000, ALIGN = 4, HEADER = 44, LIMIT = RATE * 181
const jitterSamples = 40 * RATE / 1000
export type Span={ms:number,endMs:number}



async function writeAt(fd:FileHandle,data:Buffer,position:number){
  for(let offset=0;offset<data.length;){
    const {bytesWritten}=await fd.write(data,offset,data.length-offset,position+offset)
    if(!bytesWritten) throw Error('recording_short_write')
    offset+=bytesWritten
  }
}

// Timestamps use one monotonic clock for both directions. The assistant track
// receives only ACKed Asterisk frames. Gaps without packets stay silent.
export class Stereo {
  private pcm = Buffer.alloc(HEADER + LIMIT * ALIGN)
  private end = [0,0]
  private received = 0
  private anchors:{offset:number,sample:number}[] = []
  private arrivals:{offset:number,ms:number}[] = []
  private fd?:FileHandle
  private file?:string
  private writing:Promise<void>=Promise.resolve()
  private written=0
  private dirty=Infinity
  private closing=false
  clipped = false

  get durationMs(){return Math.ceil(Math.max(...this.end)/8)}
  get inputEndMs(){return Math.ceil(this.end[0]/8)}
  get outputEndMs(){return Math.ceil(this.end[1]/8)}
  get inputHoles(){return inputHoles(this.pcm.subarray(HEADER,HEADER+this.end[0]*ALIGN))}

  // Realtime counts *appended audio*, not elapsed time, and includes the
  // configured prefix in audio_start_ms. Preserve that prefix for seeking.
  inputTime(offsetMs:number, end=false):number|undefined {
    if(!Number.isFinite(offsetMs) || offsetMs<0 || !this.received) return
    const offset=Math.round(offsetMs*8)
    if(offset>this.received) return
    const anchor=this.anchors.findLast(a=>a.offset<=Math.max(0,offset-(end?1:0)))
    if(anchor) return Math.round((anchor.sample+offset-anchor.offset)/8)
  }

  // The WAV preserves contiguous media even if several packets arrive
  // together. For interruption timing use the actual receipt of the packet
  // containing the onset, before the microphone filter buffers the word.
  inputArrival(offsetMs:number):number|undefined {
    if(!Number.isFinite(offsetMs)||offsetMs<0)return
    const offset=Math.round(offsetMs*8)
    if(offset>=this.received)return
    return this.arrivals.findLast(a=>a.offset<=offset)?.ms
  }

  append(track: 0 | 1, bytes: Buffer, elapsedMs: number): number {
    const target = Math.round(elapsedMs * 8) - bytes.length
    const cursor = this.end[track]
    const first = Math.min(LIMIT,target > cursor + jitterSamples || !cursor ? Math.max(0,target) : cursor)
    const count = Math.min(LIMIT-first, bytes.length)
    if(count!==bytes.length) this.clipped=true
    // Either track may fill samples inside an earlier checkpoint, notably
    // Asterisk's last in-flight ACK. Revisit only that suffix on the next save.
    if(count) this.dirty=Math.min(this.dirty,HEADER+first*ALIGN)
    if(!track && count) {
      if(!this.received || first!==cursor) this.anchors.push({offset:this.received,sample:first})
      if(this.arrivals.at(-1)?.ms!==elapsedMs)this.arrivals.push({offset:this.received,ms:elapsedMs})
      this.received+=count
    }
    for (let i=0; i<count; i++) {
      this.pcm.writeInt16LE(table[bytes[i]], HEADER+(first+i)*ALIGN+track*2)
    }
    this.end[track] = first + count
    return Math.round(first / 8)
  }

  // Offline only. Scan *uncovered* caller audio in the very same PCM that
  // will be saved. Never bridge a recognized turn, even during overlapping
  // speech. VAD identifies candidates for review, never words or speakers.
  unaccounted(covered:Span[]):Span[] {
    if(!VoiceDetector) throw Error('vad_unavailable')
    const spans:Span[]=[]
    const frame=new Int16Array(160)
    let from=0
    for(const span of [...covered].sort((a,b)=>a.ms-b.ms).concat({ms:this.inputEndMs,endMs:this.inputEndMs})) {
      const to=Math.min(span.ms,this.inputEndMs)
      if(to-from>=80){
        const vad=new VoiceDetector(VADMode.AGGRESSIVE,RATE)
        let first=-1,last=-1,frames=0
        const close=()=>{
          if(frames>=4) spans.push({ms:Math.max(from,first-100),endMs:Math.min(to,last+140)})
          first=last=-1
          frames=0
        }
        try {
          for(let t=from;t+20<=to;t+=20){
            let power=0
            for(let i=0;i<frame.length;i++){
              const s=this.pcm.readInt16LE(HEADER+(t*8+i)*ALIGN)
              frame[i]=s
              power+=s*s
            }
            const result=vad.processFrame(frame)
            if(result===VADEvent.ERROR) throw Error('vad_failed')
            if(result===VADEvent.VOICE && power>=frame.length*100*100) {
              if(first<0) first=t
              last=t+20
              frames++
            } else if(last>=0 && t-last>=280) close()
          }
          close()
        } finally { frame.fill(0);vad.destroy() }
      }
      from=Math.max(from,span.endMs)
    }
    return spans
  }

  wav(elapsedMs: number): Buffer | undefined {
    const b = this.pcm
    if (!this.end[0] && !this.end[1]) return
    const size = Math.min(LIMIT, Math.max(Math.round(elapsedMs*8), ...this.end))*ALIGN
    b.write('RIFF',0)
    b.writeUInt32LE(size+36,4)
    b.write('WAVEfmt ',8)
    b.writeUInt32LE(16,16)
    b.writeUInt16LE(1,20)
    b.writeUInt16LE(2,22)
    b.writeUInt32LE(RATE,24)
    b.writeUInt32LE(RATE*ALIGN,28)
    b.writeUInt16LE(ALIGN,32)
    b.writeUInt16LE(16,34)
    b.write('data',36)
    b.writeUInt32LE(size,40)
    return b.subarray(0,HEADER+size)
  }

  checkpoint(file:string,elapsedMs:number):Promise<boolean>{
    if(this.closing || (this.file!==undefined&&this.file!==file)) return Promise.reject(Error('recording_closed'))
    this.file=file
    const task=this.writing.then(async()=>{
      const wav=this.wav(elapsedMs)
      if(!wav) return false
      const start=Math.min(this.written,this.dirty)
      // Copy before yielding: the phone can continue appending on both tracks
      // while the filesystem operations run in Node's worker pool.
      const data=Buffer.from(wav.subarray(start))
      const header=Buffer.from(wav.subarray(0,HEADER))
      this.dirty=Infinity
      try{
        const fd=this.fd??=await open(file,'wx',0o600)
        if(data.length){
          await writeAt(fd,data,start)
          await fd.datasync()
        }
        // The previous RIFF length remains valid until the new PCM is durable.
        // First write includes a complete header; later ones only replace it last.
        if(start&&this.written!==wav.length) {
          await writeAt(fd,header,0)
          await fd.datasync()
        }
        this.written=wav.length
        return true
      }catch(e){
        this.dirty=Math.min(this.dirty,start)
        throw e
      }finally{data.fill(0)}
    })
    this.writing=task.then(()=>{},()=>{})
    return task
  }

  async finishFile(file:string,elapsedMs:number):Promise<boolean>{
    const done=this.checkpoint(file,elapsedMs)
    this.closing=true
    try {
      if(!await done||!this.fd) return false
      // Never reopen a recording by path. Reject a replaced path even when
      // the descriptor still points at the private original inode.
      const [named,opened]=await Promise.all([lstat(file),this.fd.stat()])
      return named.isFile()&&named.dev===opened.dev&&named.ino===opened.ino
    } finally {await this.fd?.close()}
  }

  save(file: string, elapsedMs: number): boolean {
    const audio = this.wav(elapsedMs)
    if(!audio) return false
    const fd = openSync(file,'wx',0o600)
    try {
      writeFileSync(fd,audio)
    } catch (e) {
      unlinkSync(file)
      throw e
    } finally { closeSync(fd) }
    return true
  }

  clear() { this.pcm.fill(0); this.anchors.length=0; this.arrivals.length=0; this.received=0; this.end=[0,0] }
}

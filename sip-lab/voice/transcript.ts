import type { Stereo, Span } from './stereo.ts'

type Speaker='user'|'assistant'
export type Line={speaker:Speaker,text:string,ms:number}
type Reason='interrupted'|'transcription_failed'|'empty_transcript'|'transcription_timeout'|
  'audio_uncommitted'|'transport_error'|'missing_timestamp'
type Gap=Span&{speaker:Speaker,reason:Reason}
type Turn={
  ms?:number,endMs?:number,text?:string,failed?:boolean,published?:boolean,
  committed?:boolean,played?:boolean,completed?:boolean,cut?:boolean,responseId?:string,
  startOffset?:number,stopOffset?:number,
  prefix?:{text:string,endMs:number,saved?:boolean}
}
type Answer={
  id:string,status:string,
  output?:{id:string,status?:string,content?:{type:string,transcript?:string}[]}[]
}

export const partKey=(id:string,index:number)=>id+':'+index

// WebSocket arrival order is not conversation order. Keep each side and
// content part independent until the audio clock and a final ASR event agree.
export class Transcript {
  readonly lines:Line[]=[]
  private input=new Map<string,Turn>()
  private output=new Map<string,Turn>()
  private aliases=new Map<string,string>()
  private recording:Stereo
  private emit:(line:Line)=>void

  constructor(recording:Stereo,emit:(line:Line)=>void){
    this.recording=recording
    this.emit=emit
  }

  private turn(map:Map<string,Turn>,key:string){
    if(map===this.input)key=this.aliases.get(key)??key
    let turn=map.get(key)
    if(!turn) {turn={};map.set(key,turn)}
    return turn
  }
  private publish(t:Turn,speaker:Speaker){
    if(t.published||!t.text||t.ms===undefined||t.failed) return
    if(speaker==='assistant'&&(!t.played||!t.completed||t.cut)) return
    t.published=true
    const line={speaker,text:t.text,ms:t.ms}
    this.lines.push(line)
    this.emit(line)
  }
  start(id:string,offset:number){
    const t=this.turn(this.input,id)
    if(t.ms===undefined) {
      t.startOffset=offset
      t.ms=this.recording.inputTime(offset)
    }
    this.publish(t,'user')
    return t.ms
  }
  stop(id:string,offset:number){
    const t=this.turn(this.input,id)
    // Keep an out-of-range timestamp unresolved. The last packet may still
    // arrive before finish(). Never treat a guess as a verified end time.
    if(t.endMs===undefined) {
      t.stopOffset=offset
      t.endMs=this.recording.inputTime(offset,true)
    }
    t.committed=true
    return t.endMs??this.recording.inputEndMs
  }
  commit(id:string,manualId?:string){
    // A manual commit during active VAD can change the provisional item_id.
    if(manualId&&id!==manualId) {
      const current=this.input.get(manualId)
      if(current&&!current.committed&&!this.input.get(id)?.published) {
        this.input.delete(manualId)
        this.aliases.set(manualId,id)
        const target=this.input.get(id)
        this.input.set(id,current.published?current:{...current,...target})
      }
    }
    const t=this.turn(this.input,id)
    t.committed=true
    if(manualId) t.endMs??=this.recording.inputEndMs
    this.publish(t,'user')
  }
  user(id:string,text:unknown,failed:boolean){
    const t=this.turn(this.input,id)
    if(t.published || (t.text&&!t.failed))return
    t.failed=failed
    t.text=typeof text==='string'?text.trim():''
    this.publish(t,'user')
  }
  // ASR completions may arrive out of order. An item without a final
  // must never borrow a previous caller turn, even if timestamps overlap.
  userText(id:string){
    const t=this.input.get(this.aliases.get(id)??id)
    return t&&!t.failed?t.text??'':''
  }
  enqueue(key:string,responseId:string){
    this.turn(this.output,key).responseId=responseId
  }
  confirm(key:string,ms:number,endMs:number){
    const t=this.turn(this.output,key)
    const first=t.ms===undefined
    t.ms??=ms
    t.endMs=endMs
    return first
  }
  // Local synthesis knows exact phrase boundaries. A full phrase only
  // becomes eligible after the PBX confirms its final sample. Keep the
  // prefix separate until we know if the whole response made it through.
  playedPhrase(key:string,text:string,endMs:number) {
    const t=this.output.get(key)
    const phrase=text.trim()
    if(!t||t.published||!phrase||t.ms===undefined||t.endMs===undefined||
       !Number.isSafeInteger(endMs)||endMs>t.endMs||endMs<=(t.prefix?.endMs??t.ms))return
    t.prefix={text:t.prefix?t.prefix.text+' '+phrase:phrase,endMs}
  }
  played(key:string){
    const t=this.turn(this.output,key)
    t.played=true
    this.publish(t,'assistant')
  }
  cut(key:string){
    this.turn(this.output,key).cut=true
  }
  assistant(key:string,text:unknown){
    const t=this.turn(this.output,key)
    if(typeof text==='string') t.text=text.trim()
    this.publish(t,'assistant')
  }
  response(response:Answer){
    // Both output_audio.done and output_audio_transcript.done can be sent for
    // cancelled responses. Even final text must wait for all PBX packet ACKs.
    for(const t of this.output.values()){
      if(t.responseId!==response.id||t.completed!==undefined) continue
      t.completed=response.status==='completed'
      if(!t.completed) t.cut=true
    }
    for(const item of response.output??[]){
      item.content?.forEach((part,index)=>{
        const key=partKey(item.id,index)
        const external=(part.type==='output_text'||part.type==='text')&&this.output.get(key)?.responseId===response.id
        if(!external&&part.type!=='output_audio'&&part.type!=='audio') return
        const t=this.turn(this.output,key)
        t.completed=response.status==='completed'&&(!item.status||item.status==='completed')
        if(!t.completed) t.cut=true
        if(!t.text&&typeof part.transcript==='string') t.text=part.transcript.trim()
      })
    }
    for(const t of this.output.values()) if(t.responseId===response.id) this.publish(t,'assistant')
  }
  get pending(){
    for(const t of this.input.values()) if(!t.failed&&(t.text===undefined||t.ms===undefined||!t.committed)) return true
    for(const t of this.output.values()) if(t.played&&!t.cut&&!t.published) return true
    return false
  }
  finish(transportLost:boolean){
    const transcriptGaps:Gap[]=[]
    const transcriptSpans:(Span&{speaker:Speaker})[]=[]
    const covered:Span[]=[]
    let missing=0,detectorFailed=false
    for(const t of this.input.values()){
      if(t.ms===undefined&&t.startOffset!==undefined)t.ms=this.recording.inputTime(t.startOffset)
      if(t.endMs===undefined&&t.stopOffset!==undefined)t.endMs=this.recording.inputTime(t.stopOffset,true)
      this.publish(t,'user')
    }
    const users=[...this.input.values()].sort((a,b)=>(a.ms??Infinity)-(b.ms??Infinity))
    for(const [index,t] of users.entries()){
      if(t.ms===undefined){missing++;continue}
      const ms=t.ms
      const endMs=Math.min(t.endMs??Infinity,users[index+1]?.ms??Infinity,this.recording.inputEndMs)
      if(endMs<=ms){missing++;continue}
      if(t.published&&t.endMs===undefined){
        // A final text can be valid even when we lost the stop event. It
        // cannot vouch for the entire rest of the caller's recording.
        missing++
        continue
      }
      covered.push({ms,endMs})
      if(t.published) transcriptSpans.push({speaker:'user',ms,endMs})
      else transcriptGaps.push({speaker:'user',ms,endMs,
        reason:t.failed?'transcription_failed':t.text===''?'empty_transcript':transportLost?'transport_error':
          !t.committed?'audio_uncommitted':'transcription_timeout'})
    }
    for(const t of this.output.values()){
      if(t.ms===undefined||!t.endMs||t.endMs<=t.ms) continue
      if(t.published){
        transcriptSpans.push({speaker:'assistant',ms:t.ms,endMs:t.endMs})
        continue
      }
      if(t.prefix){
        if(!t.prefix.saved){
          const line:Line={speaker:'assistant',ms:t.ms,text:t.prefix.text}
          t.prefix.saved=true
          this.lines.push(line)
          this.emit(line)
        }
        transcriptSpans.push({speaker:'assistant',ms:t.ms,endMs:t.prefix.endMs})
      }
      const start=t.prefix?.endMs??t.ms
      if(start>=t.endMs)continue
      transcriptGaps.push({speaker:'assistant',ms:start,endMs:t.endMs,
        reason:t.cut?'interrupted':transportLost?'transport_error':!t.played?'interrupted':
          t.text===''?'empty_transcript':'transcription_timeout'})
    }
    try{
      for(const span of this.recording.unaccounted(covered)) {
        transcriptGaps.push({...span,speaker:'user',reason:transportLost?'transport_error':
          missing?'missing_timestamp':'audio_uncommitted'})
      }
    }catch{detectorFailed=true}
    this.lines.sort((a,b)=>a.ms-b.ms)
    transcriptSpans.sort((a,b)=>a.ms-b.ms)
    transcriptGaps.sort((a,b)=>a.ms-b.ms)
    const interruptedAssistantLines=transcriptGaps.filter(g=>g.speaker==='assistant'&&g.reason==='interrupted').length
    const transcriptErrors=missing+transcriptGaps.length-interruptedAssistantLines+Number(detectorFailed)+Number(this.recording.clipped)
    return {
      transcriptGaps,transcriptSpans,transcriptErrors,interruptedAssistantLines,
      transcriptUnplaced:users.flatMap(t=>t.ms===undefined&&t.text&&!t.failed?[t.text]:[]),
      transcriptComplete:!transportLost&&!transcriptErrors&&!interruptedAssistantLines,
      transcriptTransportLost:transportLost,transcriptDetectorFailed:detectorFailed,
      transcriptMissingTimestamps:missing,recordingClipped:this.recording.clipped
    }
  }
}

import {pcma} from './pcma.ts'

export type LocalTranscript={text:string,raw?:string}
type Deliver=(id:string,text:string,raw?:string)=>void
export type Standby={
  /** A prepared worker can still exit or time out during the call. */
  readonly alive?:boolean
  /** Opt in only for a warm decoder that can keep up with phone audio. */
  readonly predecodeDuringPause?:boolean
  prepare():Promise<void>
  transcribe(pcm:Buffer):Promise<string|LocalTranscript>
  close():void
}

// Use the same gated sample clock as SpeechFrames. Only keep data for
// unanswered turns, plus the 120 ms of leading audio for the next turn.
// The call's 175 s wall limit also bounds the sample buffer.
export class SttRescue {
  private stream=Buffer.alloc(181*8000)
  private end=0
  private wiped=0
  private starts=new Map<string,number>()
  private spans=new Map<string,{end:number,stoppedAt:number}>()
  private standby:Standby
  private deliver?:Deliver
  private stopped=false
  private ready=false
  private chain=Promise.resolve()
  private timings:number[]=[]
  private endToFinal:number[]=[]
  private previewed=new Map<string,{received:number,end:number,result:Promise<LocalTranscript>}>()
  private reused=0
  private delayed=0
  private computing?:Promise<LocalTranscript>
  private empty=0
  private ids:number[]=[]
  private repaired:number[]=[]
  private repairTimeouts=0
  private previewBudget=0
  constructor(standby:Standby){this.standby=standby}
  async prepare(){
    try{
      await this.standby.prepare()
      this.ready=!this.stopped
    }catch{this.close()}
  }
  get available(){return this.ready&&!this.stopped&&this.standby.alive!==false}
  get pendingPreview(){return this.computing}
  get eager(){return this.available&&this.standby.predecodeDuringPause===true}
  get active(){return !!this.deliver}
  append(input:Buffer){
    if(!this.available)return
    if(this.end<this.stream.length)input.copy(this.stream,this.end)
    this.end+=input.length
  }
  consumed(){if(this.available)this.prune()}
  start(id:string,offset:number){
    if(this.available)this.starts.set(id,Math.round(offset*8))
  }
  stop(id:string,end:number){
    if(!this.available)return
    this.spans.set(id,{end:Math.round(end*8),stoppedAt:performance.now()})
    if(this.active)this.schedule(id)
  }
  // Hide part of the local decoding time inside the existing pause. Padding
  // stays inside the offline decoder. No EOU, speaker text or external
  // request is emitted until every predicted quiet sample is verified.
  preview(id:string,received:number,end:number){
    // The warm, streaming-capable standby can start inside a pause. A
    // heavier decoder only does so on failover or after a missed turn.
    if((!this.eager&&!this.active&&!this.previewBudget)||!this.available||this.computing||this.spans.size)return
    const start=this.starts.get(id)
    if(start===undefined||start<this.wiped||received>this.end||received<=start||
       end<=received||end>this.stream.length||end-start>30*8000)return
    // Quiet background is not necessarily a closed speech gate. Do not
    // queue a prediction over an audible word ending or an in-breath.
    if(received<160||!this.stream.subarray(received-160,received).every(b=>b===0xd5))return
    this.precompute(id,start,received,end)
  }
  // Only for a completed turn whose cloud final is already late. Use the
  // exact captured span, even if a subsequent utterance has since started.
  delayedFinal(id:string){
    if(this.active||!this.available)return
    const start=this.starts.get(id),end=this.spans.get(id)?.end
    if(start===undefined||end===undefined||start<this.wiped||end>this.end||
       end<=start||end>this.stream.length||end-start>30*8000)return
    const previous=this.verified(id,end)
    if(previous)return previous
    if(this.computing)return
    this.delayed++
    return this.precompute(id,start,end,end)
  }
  private verified(id:string,end:number){
    const early=this.previewed.get(id)
    if(early&&early.end===end&&this.stream.subarray(early.received,end).every(b=>b===0xd5))
      return early.result
  }
  private precompute(id:string,start:number,received:number,end:number){
    const result=this.decode(start,received,end).finally(()=>{this.computing=undefined})
    this.computing=result
    this.previewed.set(id,{received,end,result})
    return result
  }
  private async decode(start:number,received:number,end:number):Promise<LocalTranscript>{
    const pcm=Buffer.alloc((end-start)*2)
    for(let i=start;i<end;i++)
      pcm.writeInt16LE(pcma[i<received?this.stream[i]:0xd5],2*(i-start))
    try{
      const result=await this.standby.transcribe(pcm)
      if(typeof result==='string')return {text:result.trim()}
      const raw=result.raw?.trim()
      return {text:result.text.trim()||raw||'',raw}
    }catch{return {text:''}}
    finally{pcm.fill(0)}
  }
  private prune(){
    const first=this.starts.values().next().value
    // Keep room for the previous packet and the detector's lookback.
    const before=Math.min(first??Infinity,this.end-8000,this.stream.length)
    if(before>this.wiped){
      this.stream.fill(0,this.wiped,before)
      this.wiped=before
    }
  }
  accept(id:string){
    this.starts.delete(id)
    this.spans.delete(id)
    this.previewed.delete(id)
    this.prune()
  }
  // An empty EOU can mean the server cursor fell *inside* the last
  // spoken word. Never use a partial cloud hypothesis. Decode the same
  // complete, gated span locally without retiring a healthy stream.
  // Sequence all callbacks on one chain so a fast next cloud answer
  // cannot overtake a repair, even across a transport failure.
  cloudFinal(id:string,text:string,deliver:Deliver){
    if(this.stopped||this.active)return
    this.previewBudget=text?Math.max(0,this.previewBudget-1):2
    if(!text&&this.available)return this.schedule(id,deliver)
    this.accept(id)
    this.chain=this.chain.then(()=>{if(!this.stopped)deliver(id,text)})
  }
  // The decoder already finished within the deadline. Waiting behind a
  // previous turn must not turn its verified text into an empty transcript.
  lateFinal(id:string,result:LocalTranscript,deliver:Deliver){
    if(this.stopped||this.active)return
    this.previewBudget=2
    this.schedule(id,deliver,result)
  }
  drain(){return this.chain}
  activate(deliver:Deliver){
    if(!this.available||this.active)return false
    this.deliver=deliver
    for(const id of this.spans.keys())this.schedule(id)
    return true
  }
  private schedule(id:string,repair?:Deliver,ready?:LocalTranscript){
    // Once switched, never join late gRPC text to the local answer.
    this.chain=this.chain.then(async()=>{
      if(this.stopped)return
      const start=this.starts.get(id),span=this.spans.get(id)
      if(!span)return
      const {end,stoppedAt}=span
      const now=performance.now()
      let transcript:LocalTranscript={text:''}
      // Do not truncate a long turn. Losing its beginning can change a
      // negation or move a number to another product.
      // Do not block subsequent good cloud turns on a stalled Mac.
      // This budget starts at EOU, including the time spent in the cloud.
      const remaining=1000-(now-stoppedAt)
      if(ready){this.reused++;transcript=ready}
      else if(repair&&remaining<=0)this.repairTimeouts++
      else if(start!==undefined&&start>=this.wiped&&end<=this.end&&
         end<=this.stream.length&&end>start&&end-start<=30*8000){
        const early=this.verified(id,end)
        if(early)this.reused++
        const result=early??this.decode(start,end,end)
        if(repair){
          let timer:NodeJS.Timeout|undefined
          const expires=new Promise<LocalTranscript>(resolve=>{
            timer=setTimeout(()=>{this.repairTimeouts++;resolve({text:''})},remaining)
          })
          try{transcript=await Promise.race([result,expires])}finally{clearTimeout(timer)}
        }else transcript=await result
      }
      if(this.stopped)return
      this.accept(id)
      const {text,raw}=transcript
      if(!text)this.empty++
      const done=performance.now()
      this.timings.push(Math.round(done-now))
      this.endToFinal.push(Math.round(done-stoppedAt))
      const turn=Number(id.slice(4))
      this.ids.push(turn)
      if(repair&&text)this.repaired.push(turn)
      const publish=repair??this.deliver
      publish?.(id,text,raw)
    })
  }
  metrics():Record<string,number|number[]>{
    return {
      ...(this.delayed?{localSttDelayedPreviews:this.delayed}:{}),
      ...(this.repaired.length?{localSttRepairedTurns:this.repaired}:{}),
      ...(this.repairTimeouts?{localSttRepairTimeouts:this.repairTimeouts}:{}),
      ...(this.active||this.ids.length?{localSttMs:this.timings,localSttEndToFinalMs:this.endToFinal,localSttTurns:this.ids,
        localSttEmpty:this.empty,localSttReused:this.reused}:{})
    }
  }
  close(){
    if(this.stopped)return
    this.stopped=true
    this.stream.fill(0)
    this.starts.clear()
    this.spans.clear()
    this.previewed.clear()
    this.standby.close()
  }
}

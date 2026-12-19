// Adapt only assistant output_text. Input ASR, instructions, tool arguments and
// tool results must never be treated as speech. Keep one stream per content part.
import { createEleven, elevenConfig, type ElevenStream } from './eleven.ts'
import { partKey } from './transcript.ts'

// Only the local engine can attach the exact phrase to its complete audio.
// A streaming engine may have arbitrary packet boundaries.
export type Synthesize = (hooks:{
  audio:(alaw:Buffer,phrase?:string)=>void, done:()=>void, error:(code:string)=>void
  omitted?:()=>void
}) => ElevenStream
export function prepareEleven():Synthesize {
  // Snapshot both credentials before signalling the phone. No network or audio here.
  const config=elevenConfig()
  return hooks=>createEleven(config,hooks)
}

type Part = {
  id:string, index:number, response:string, text:string,
  sent:number, final:boolean, stream?:ElevenStream, audio:boolean,
}
type Hooks = {
  enqueue:(id:string,index:number,response:string)=>void
  audio:(id:string,index:number,data:Buffer,phrase?:string)=>void
  finish:(id:string,index:number,text:string)=>void
  omitted?:(id:string,index:number)=>void
  fail:(reason:string)=>void
}
type Delta = {item_id:string,content_index:number,response_id:string,delta?:string,text?:string}
type Answer = {id:string,status:string,output?:{
  id:string,type:string,role?:string,status?:string,content?:{type:string,text?:string}[]
}[]}

export class ElevenOutput {
  private queue=new Map<string,Part>()
  private ended=new Set<string>()
  private factory:Synthesize
  private hooks:Hooks
  private failed=false
  characters=0
  streams=0
  constructor(factory:Synthesize,hooks:Hooks){
    this.factory=factory
    this.hooks=hooks
  }

  private fail(reason:string){
    if(this.failed)return
    this.failed=true
    this.cancel()
    this.hooks.fail(/^(?:eleven|omni)_[a-z0-9_]{1,60}$/.test(reason)?reason:'eleven_tts_error')
  }
  // Serialize content parts. An early packet for part two must not overtake
  // a slower first part. Playout retains FIFO order until the last PBX ACK.
  private pump(){
    const part=this.queue.values().next().value
    if(!part||this.failed)return
    const key=partKey(part.id,part.index)
    const current=()=>this.queue.get(key)===part
    try {
      if(!part.stream){
        this.streams++
        part.stream=this.factory({
          omitted:()=>{
            if(!current())return
            if(part.audio||!part.final||!this.hooks.omitted)return this.fail('omni_incomplete')
            this.queue.delete(key)
            this.hooks.omitted(part.id,part.index)
            this.pump()
          },
          audio:(data,phrase)=>{
            if(!current()||!data.length)return
            part.audio=true
            this.hooks.audio(part.id,part.index,data,phrase)
          },
          done:()=>{
            if(!current())return
            if(!part.audio||!part.final)return this.fail('eleven_incomplete')
            this.queue.delete(key)
            this.hooks.finish(part.id,part.index,part.text.trim())
            this.pump()
          },
          error:reason=>{if(current())this.fail(reason)}
        })
        if(!current()){part.stream.cancel();return}
      }
      if(part.sent<part.text.length){
        const fragment=part.text.slice(part.sent)
        this.characters+=fragment.length
        part.sent=part.text.length
        part.stream.write(fragment)
      }
      if(current()&&part.final)part.stream.finish()
    } catch {this.fail('eleven_stream_error')}
  }

  text(event:Delta,final:boolean){
    if(this.failed)return
    const {item_id:id,content_index:index,response_id:response}=event
    if(!id||!response||!Number.isInteger(index)||index<0)return this.fail('eleven_bad_event')
    const key=partKey(id,index)
    if(this.ended.has(key))return
    let part=this.queue.get(key)
    const value=final?event.text:event.delta
    if(!part) {
      if(typeof value!=='string'||!value.trim())return
      if(this.queue.size>=8)return this.fail('eleven_queue_limit')
      part={id,index,response,text:'',sent:0,final:false,audio:false}
      this.queue.set(key,part)
      this.hooks.enqueue(id,index,response)
    }
    if(part.response!==response)return this.fail('eleven_bad_event')
    if(final) {
      // done carries the entire text, not another delta.
      if(typeof value==='string'&&value.trim()){
        if(!value.startsWith(part.text)&&value.trim()!==part.text.trim())
          return this.fail('eleven_text_mismatch')
        if(value.startsWith(part.text))part.text=value
      }
      part.final=true
      this.ended.add(key)
    } else if(typeof value==='string')part.text+=value
    if(part.text.length>1500)return this.fail('eleven_text_limit')
    if(this.queue.values().next().value===part)this.pump()
  }

  response(answer:Answer){
    if(this.failed||answer.status!=='completed')return
    // Also accept providers that send only the final message in response.done.
    for(const item of answer.output??[]){
      if(item.type!=='message'||item.role!=='assistant')continue
      if(item.status&&item.status!=='completed')return this.fail('eleven_incomplete')
      item.content?.forEach((part,index)=>{
        if(part.type==='output_text'||part.type==='text')
          this.text({item_id:item.id,content_index:index,response_id:answer.id,text:part.text},true)
      })
    }
    for(const p of this.queue.values())if(p.response===answer.id&&!p.final)
      this.text({item_id:p.id,content_index:p.index,response_id:p.response},true)
  }

  cancel(){
    const parts=[...this.queue.values()]
    this.queue.clear()
    for(const part of parts){
      this.ended.add(partKey(part.id,part.index))
      part.stream?.cancel()
    }
    // Parts without a single byte have no Playout cut to report.
    return parts.filter(p=>!p.audio).map(p=>p.id)
  }
}

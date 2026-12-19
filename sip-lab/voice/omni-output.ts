import type { Synthesize } from './eleven-output.ts'
import type { OmniVoice } from './omni.ts'
import { OmniTurnText } from './omni-turn.ts'

// Ignore subsequent questions only after a whole question was selected.
// No partial number, unit, or negation is spliced from different sentences.
export function singleQuestion(adapt:(s:string)=>string){
  let asked=false
  return (raw:string)=>{
    if(asked)return ''
    const spoken=adapt(raw)
    // An intentional replacement can itself be a complete short answer.
    // Restoring the original fallback in that case would undo the guard.
    if(spoken===raw&&/^(?:хорошо|отлично|поняла?|спасибо(?: за уточнение)?)(?:, (?:спасибо(?: за уточнение)?|поняла?|извините|я уточню|уточнение понятно[е]?))?[.!]$/iu.test(spoken))return ''
    if((spoken.includes('?')&&!/на чём я остановил/iu.test(spoken))||
      spoken!==raw&&/передам условия на расчёт/iu.test(spoken))asked=true
    return spoken
  }
}

// Match the campaign's existing text-to-PCMA interface. One content part
// may contain several full sentences. Play each as soon as it is ready.
export function localOutput(local:Pick<OmniVoice,'render'|'cancelPending'>,guard?:()=>((s:string)=>string|null),
  parts?:(phrase:string)=>string[]):Synthesize {
  return hooks=>{
    let closed=false,finished=false
    const current=()=>!closed
    let chain=Promise.resolve()
    const fail=()=>{
      if(closed)return
      closed=true
      local.cancelPending()
      hooks.error('omni_synthesis_failed')
    }
    const choose=guard?.()
    let last='',submitted=false,blocked=false
    const render=(phrase:string)=>{
      submitted=true
      chain=chain.then(async()=>{
        if(closed)return
        const packet=await local.render(phrase,current)
        if(closed)return
        if(!packet.length)return fail()
        hooks.audio(packet,phrase)
      }).catch(fail)
    }
    const parser=new OmniTurnText(raw=>{
      last=raw
      const phrase=choose?choose(raw):raw
      if(phrase===null)blocked=true
      if(phrase)for(const part of parts?.(phrase)??[phrase])render(part)
    })
    return {
      write(delta){
        if(!closed&&!finished)try{parser.text({delta},false)}catch{fail()}
      },
      finish(){
        if(closed||finished)return
        finished=true
        try{
          parser.text({},true)
          if(parser.onlyMarker)blocked=true
          else parser.complete()
          // A deliberately removed introduction must never be restored by
          // the fallback for a standalone short acknowledgement.
          if(!submitted&&blocked){
            // The dialogue adapter commits its history after text.done.
            // Retire the omitted message only once that commit has run.
            queueMicrotask(()=>{if(!closed){closed=true;hooks.omitted?.()}})
            return
          }
          if(!submitted&&last)render(last)
          void chain.then(()=>{if(!closed){closed=true;hooks.done()}})
        }catch{fail()}
      },
      cancel(){
        if(closed)return
        closed=true
        local.cancelPending()
      }
    }
  }
}

// The PBX acknowledges 160-byte frames. A phrase boundary can lie inside
// a frame, so count PCMA samples, never text length or generation time.
export class PhrasePlayback {
  private queue=new Map<string,{phrase:string,left:number}[]>()
  add(key:string,phrase:string,samples:number){
    const list=this.queue.get(key)??[]
    list.push({phrase,left:samples})
    this.queue.set(key,list)
  }
  confirm(key:string,samples:number,endMs:number,played:(text:string,endMs:number)=>void){
    const list=this.queue.get(key)
    if(!list)return
    while(samples>0&&list.length){
      const current=list[0]
      if(samples<current.left){current.left-=samples;return}
      samples-=current.left
      list.shift()
      played(current.phrase,endMs-Math.floor(samples/8))
    }
    if(!list.length)this.queue.delete(key)
  }
  clear(key:string){this.queue.delete(key)}
}

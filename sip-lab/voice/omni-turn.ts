import {completeStatements} from './local-profile.ts'

// The local model accepts complete phrases, not word tokens. Let a full
// sentence start rendering while the text model is writing the next one.
type Piece={raw:string,submitted:string,done:boolean}
type TextEvent={output_index?:number,content_index?:number,delta?:string,text?:string}
type Output={type?:string,role?:string,content?:{type?:string,text?:string}[]}

const clean=(text:string)=>text.replace(/[*_#`]+/gu,'').replace(/\s+/gu,' ').trim()
// These trailing YandexGPT markers contain no sentence boundary, so they
// stay buffered until done. Strip only the final suffix, never run it.
const endCallSuffix=/(?:\[\s*end_?call(?:\s*\{\s*\})?\s*\]|\[TOOLCALLSTART\]\s*end_?call|(?:^|\s)end_?call\s*\{\s*\})\s*$/iu
const lexical=/[\p{L}\p{N}]/u
const maxText=1500
const maxPhrase=250

function boundary(text:string) {
  for(const mark of text.matchAll(/[!?]+[»”")]*|\.[»”")]*/gu)){
    const end=mark.index+mark[0].length
    const head=text.slice(0,end)
    // A known full stop is unambiguous. Don't wait for the next word.
    if(completeStatements.has(head))return end
    // Keep short reactions ("Понял.") attached to the following question.
    const question=mark[0].includes('?')
    if(head.length<(question?9:16) || head.split(' ').length<(question?2:3))continue
    const tail=text.slice(end)
    if(tail && !/^\s+[«“"]?\p{Lu}/u.test(tail))continue
    if(mark[0].startsWith('.')){
      // A period can also be a decimal point, a date or an abbreviation.
      // Wait for a following sentence and a non-abbreviated last word.
      const last=text.slice(0,mark.index).match(/[а-яё]+$/u)?.[0]
      if(!tail||!last||last.length<5||/^(?:посел|килогр|прибл|просп)$/u.test(last))continue
    }
    return end
  }
  return 0
}

export class OmniTurnText {
  private pieces=new Map<string,Piece>()
  private length=0
  private count=0
  private emit:(phrase:string)=>void

  constructor(emit:(phrase:string)=>void){this.emit=emit}

  get onlyMarker(){
    return this.pieces.size>0&&[...this.pieces.values()].every(p=>
      p.done&&endCallSuffix.test(p.raw)&&!p.raw.replace(endCallSuffix,'').trim())
  }

  text(event:TextEvent,final:boolean) {
    const key=(event.output_index??0)+':'+(event.content_index??0)
    let piece=this.pieces.get(key)
    if(piece?.done)return
    if(!piece){
      if(this.pieces.size>=12||[...this.pieces.values()].some(p=>!p.done))throw Error('omni_text_order')
      piece={raw:'',submitted:'',done:false}
      this.pieces.set(key,piece)
    }
    if(!final&&typeof event.delta!=='string')throw Error('omni_bad_delta')
    const raw=final ? event.text??piece.raw : piece.raw+event.delta
    this.length+=raw.length-piece.raw.length
    if(this.length>maxText)throw Error('omni_text_limit')
    piece.raw=raw
    piece.done=final
    // output_text.done repeats the entire content. Never resubmit a phrase
    // or silently replace its text after it has already gone to the phone.
    const all=clean(final?raw.replace(endCallSuffix,''):raw)
    if(!all.startsWith(piece.submitted))throw Error('omni_text_changed')
    let rest=all.slice(piece.submitted.length).trimStart()
    if(piece.submitted)rest=rest.replace(/^[!?»”").…\s]+/u,'')
    while(lexical.test(rest)){
      const end=boundary(rest)||(final?rest.length:0)
      if(!end)break
      if(end>maxPhrase||++this.count>12)throw Error('omni_length')
      const phrase=rest.slice(0,end)
      piece.submitted=all.slice(0,all.length-rest.length+end)
      this.emit(phrase)
      rest=rest.slice(end).trimStart()
    }
  }

  complete(output:Output[]=[]){
    // Realtime can also supply the final message only in response.done.
    output.forEach((item,output_index)=>{
      if(item.role!=='assistant'||item.type&&item.type!=='message')return
      item.content?.forEach((part,content_index)=>{
        if(part.type&&part.type!=='output_text'&&part.type!=='text')return
        if(typeof part.text==='string')this.text({output_index,content_index,text:part.text},true)
      })
    })
    if([...this.pieces.values()].some(p=>!p.done))throw Error('omni_incomplete_text')
    if(!this.count)throw Error('omni_no_text')
  }
}

import {lstatSync,readFileSync} from 'node:fs'
import {compatibleBank} from './omni.ts'
import {hasSound} from './pcma.ts'
import {createHash} from 'node:crypto'

// Only non-committal interjections in the selected voice. No word that
// indicates agreement, acknowledges a price, or implies a completed task.
export const sounds=[{text:'Мм…',steps:16},{text:'Ну…',steps:16}] as const
export const pauseFile=new URL('../.runtime/omnivoice/pauses.json',import.meta.url)
export const hash=(data:Buffer)=>createHash('sha256').update(data).digest('hex')
export function loadPauses(file=pauseFile){
 try{
  const stat=lstatSync(file)
  if(!stat.isFile()||stat.uid!==process.getuid?.()||stat.mode&0o077||stat.nlink!==1||stat.size>32_000)return []
  const doc=JSON.parse(readFileSync(file,'utf8'))
  if(!compatibleBank(doc.version,'mlx','omni')||doc.clips?.length!==sounds.length)return []
  return sounds.map(({text},i)=>{
   const clip=doc.clips[i],audio=Buffer.from(clip.audio,'base64')
   if(clip.text!==text||clip.sha256!==hash(audio)||audio.length<1280||audio.length>3200||!hasSound(audio))
    throw Error('pause_clip')
   return {text,audio}
  })
 }catch{return []}
}
export const isPause=(text:string)=>sounds.some(s=>s.text===text)
export class PausePlayer{
 private timer?:NodeJS.Timeout
 private last=-Infinity
 private lastTurn=-Infinity
 private count=0
 private clips:ReturnType<typeof loadPauses>
 constructor(clips:ReturnType<typeof loadPauses>){this.clips=clips}
 cancel(){clearTimeout(this.timer);this.timer=undefined}
 arm(turn:number,elapsed:()=>number,ready:()=>boolean,send:(text:string,audio:Buffer)=>void){
  this.cancel()
  if(!this.clips.length||this.count>=3||turn-this.lastTurn<4||elapsed()-this.last<22000)return
  // Trigger only on a real model delay, before synthesis. A slow turn
  // cannot queue several pauses. A new VAD onset cancels playback normally.
  this.timer=setTimeout(()=>{
   this.timer=undefined
   if(!ready())return
   const clip=this.clips[this.count++%this.clips.length]
   this.last=elapsed()
   this.lastTurn=turn
   send(clip.text,clip.audio)
  },500)
 }
}

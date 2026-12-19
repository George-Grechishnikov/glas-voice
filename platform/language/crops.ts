import { norm } from './evidence.ts'

const crops=[
  /пшениц/gu,/пшен(?:о|а|у|ом|е)(?!\p{L})/gu,/ячмен/gu,/ов(?:ес|ся|са|су|сом)(?!\p{L})/gu,
  /кукуруз/gu,/подсолнеч|семечк/gu,/горох/gu,/рапс/gu,/со(?:я|и|ю|ей|е)(?!\p{L})/gu,
  /рожь|ржи/gu,/нут(?:а|у|ом)?(?!\p{L})/gu,/гречих|гречк/gu,/прос(?:о|а|у|ом)(?!\p{L})/gu,/чечевиц/gu
]
export function cropMentions(text:string){
  const words=norm(text)
  return crops.flatMap((p,id)=>{
    const start=Array.from(words.matchAll(p)).find(m=>!m.index||!/[\p{L}]/u.test(words[m.index-1]))?.index
    return start===undefined?[]:[{id,start,word:words.slice(start).match(/^\p{L}+/u)![0]}]
  }).sort((a,b)=>a.start-b.start)
}
export function cropIds(text:string){
  return cropMentions(text).map(x=>x.id)
}

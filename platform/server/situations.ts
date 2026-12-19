import {lstatSync,readFileSync} from 'node:fs'
import {describe,type Example} from './conversation-patterns.ts'
import {baseProfile,conversationFor,styleAvailable,type LocalChoice} from './live-conversation.ts'
import {contextExamples,gigaProfile,gigaSituations} from './giga-examples.ts'
import type {Config} from '../shared.ts'
import {supportTurn,type TurnSupport} from './giga-turn.ts'

// The style index holds categorical features. The separately approved
// example index contains only generic, de-identified buyer language.
export const situationsFile=new URL('../.runtime/procurement-situations.json',import.meta.url)
export function loadSituations(file=situationsFile):Example[][] {
 try{
  const stat=lstatSync(file)
  if(!stat.isFile()||stat.size>256000||stat.mode&0o077)return []
  const groups=JSON.parse(readFileSync(file,'utf8'))
  if(!Array.isArray(groups)||groups.length!==baseProfile.dialogs||
     !groups.every(g=>Array.isArray(g)&&g.length&&g.every((r:Example)=>
      Object.keys(r).every(k=>['features','shape','topic','words','linked'].includes(k))&&
      ['ask','check','respond'].includes(r.shape)&&typeof r.linked==='boolean'&&
      Number.isInteger(r.words)&&r.words>0&&r.words<160&&/^[a-zA-Z]+$/.test(r.topic)&&
      Array.isArray(r.features)&&r.features.length<=80&&r.features.every(k=>/^[qhs]:[a-zA-Z_]+$/.test(k))))||
     groups.flat().length!==baseProfile.replies)return []
  return groups
 }catch{return []}
}
const situations=gigaSituations??loadSituations()

// Take one vote per conversation. A long or repetitive example can't
// dominate the outcome. The current deal and repair logic have priority.
export function matchStyle(features:string[],target:string|undefined,shape:string|undefined,groups=situations){
 const question=features.find(f=>f.startsWith('q:'))
 if(!question||!features.some(f=>f.startsWith('s:')))return
 const here=new Set(features)
 const matches=groups.flatMap(dialog=>{
  let best:Example|undefined,score=0
  for(const row of dialog){
   if(!row.features.includes(question))continue
   const shared=row.features.filter(k=>here.has(k))
   if(!shared.some(f=>f.startsWith('s:')))continue
   const similarity=shared.length/(row.features.length+here.size-shared.length)
   if(similarity>=0.5&&similarity>score){best=row;score=similarity}
  }
  return best?[{row:best,score}]:[]
 }).sort((a,b)=>b.score-a.score).slice(0,5)
 // Don't let a similar story invent a new question, a promised action
 // or a condition. Only use the shape already selected for this turn.
 const compatible=matches.filter(({row})=>target?row.topic===target&&row.shape==='ask':shape&&row.shape===shape)
 if(compatible.length<2||compatible.length*2<=matches.length)return
 const sizes=compatible.map(x=>x.row.words).sort((a,b)=>a-b)
 const short=sizes[Math.floor(sizes.length/2)]<=gigaProfile.p90
 const linked=compatible.filter(x=>x.row.linked).length*2>compatible.length
 const type=compatible[0].row.shape
 return [
   type==='respond'?'Откликнись на смысл последней реплики и дай человеку слово.':
   type==='check'?'Проверь только одно условие, в котором есть сомнение.':
   linked?'Подхвати ответ продавца и свяжи его со следующим вопросом.':'Спроси по существу без оценки ответа продавца.',
   short?'Достаточно одной короткой фразы, если не нужно сверять условия.':'',
 ].filter(Boolean).join(' ')
}

export function situationGuide(c:Config,choose?:LocalChoice,withExamples=true){
 const plan=conversationFor(c,choose,false,gigaProfile)
 const available=styleAvailable(c)
 // Only a vetted standard campaign can supply this compact style paragraph.
 // The rest of the script remains the source for situational policy.
 const tone=available?c.instructions.match(/(?:^|\n)Как говорить\n([^\n]{1,430})/u)?.[1]:undefined
 const library=available&&withExamples?contextExamples():undefined
 let matched=0,considered=0
 type Focus=ReturnType<typeof conversationFor>
 type Answer=ReturnType<Focus>
 const focus=(...args:Parameters<Focus>):(NonNullable<Answer>&TurnSupport)|undefined=>{
  const [words,question,,history,disclosed]=args
  const reply=plan(...args)
  if(reply&&('localReply' in reply||reply.move==='stop'))return reply
  if(available&&disclosed&&args[5]&&reply?.move){
   const help=supportTurn(reply,history,words,question)
   const backup=help.backup
   if(backup){
    // A validated local clarification already contains the only permitted
    // question. Keep it in the audible transcript, never in the provider prompt.
    if(!backup.afterMs){
     const guard=reply.guard
     return Object.assign(reply,{backup,guard:(v:string)=>v===backup.text?v:guard(v)})
    }
    Object.assign(reply,{backup,hesitate:help.hesitate})
   }
   if(!reply.endAfterReply&&['listen','continue','several','confirmed','resume','from','openingReply'].includes(reply.move)){
    reply.instructions=reply.promptFor(help.direction,tone)
    reply.instructions+='\nНе объединяй показатели в вопросе. НДС уточняй отдельно, без предположений. Вводные звуки не добавляй.'
   }
  }
  if(available&&disclosed&&reply?.move&&library){
   const example=library.hint(reply,history,words,question)
   if(example){
    // Keep the live guard and its getters. An example exists only for this turn.
    reply.instructions+='\n'+example
    reply.styleHint=true
   }
  }
  if(!available||!disclosed||!reply?.move||!['listen','continue','several','estimate','from','openingReply','confirmed','resume'].includes(reply.move))return reply
  considered++
  const hint=matchStyle(describe(history,words,question).features,reply.target,reply.shape)
  if(hint){
   // Mutate only this request. Preserve the plan's getter for blocked turns.
   reply.instructions+='\n'+hint
   matched++
  }
  return reply
 }
 return {focus,metrics:():Record<string,number>=>available?{...library?.metrics(),styleDialogs:gigaProfile.dialogs,styleReplies:gigaProfile.replies,
  indexedDialogs:situations.length,similarSituations:matched,situationsConsidered:considered}:{}}
}

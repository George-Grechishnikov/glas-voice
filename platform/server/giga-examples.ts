import {lstatSync, readFileSync} from 'node:fs'
import {norm} from './analysis-language.ts'
import {describe, questionTopic, type Profile, type Spoken} from './conversation-patterns.ts'
import {approvedContext, digest, maxIndexBytes, type ContextIndex, type ContextRow} from './giga-approval.ts'

// The classifier ships with the code. Private neighbours and examples
// are optional. A different classifier must not use a stale private index.
const artifact = readFileSync(new URL('./giga-style.json', import.meta.url), 'utf8').trim()
export const gigaProfile: Profile = JSON.parse(artifact)
const index = new URL('../.runtime/giga-context/lessons.json', import.meta.url)

export function readExamples(path = index): ContextIndex | undefined {
  try {
    const stat = lstatSync(path)
    if (!stat.isFile() || stat.size > maxIndexBytes || stat.mode & 0o077 ||
        stat.nlink !== 1 || stat.uid !== process.getuid?.()) return
    const input = readFileSync(path)
    if (!approvedContext(input)) return
    const bundle: ContextIndex = JSON.parse(input.toString('utf8'))
    if (bundle.profileHash && bundle.profileHash !== digest(artifact)) return
    return bundle
  } catch {
    return undefined
  }
}

const data = readExamples()
export const gigaSituations = data?.situations
export function gigaContextStatus() {
  return {
    dialogs: gigaProfile.dialogs,
    replies: gigaProfile.replies,
    indexedDialogs: gigaSituations?.length ?? 0,
    examples: data?.rows.length ?? 0,
    extensionExamples: data?.rows.filter(row => row.from === 'extension').length ?? 0
  }
}

const goals:Record<string,string>={
 offer:'можно обсудить продажу, товар ещё не назван',
 price:'узнаём цену самовывозом за тонну',
 place:'культура известна, откуда забирать ещё не сказали',
 quality:'спрашиваем об известном качестве одной партии',
 volume:'спрашиваем об объёме одной партии',
 tax:'после цены уточняем НДС'
}
type Plan={move?:string,target?:string,subject?:string,endAfterReply?:boolean,progressQuestion?:string}
type Context=ReturnType<typeof describe>
function purpose(p:Plan,ctx:Context,words:string,question:string){
 const m=p.move
 if(!m||m==='narrow'||p.endAfterReply||ctx.flags.has('stop')||ctx.flags.has('none'))return
 if(m==='openingReply'||m==='missingCrop')return 'offer'
 if(m==='indicatorMissing')return m
 if(m==='purpose'||m==='pickupRole'||m==='repair')return m
 if(m==='askTax')return 'tax'
 if(m==='progress'&&p.progressQuestion){
  const topic=questionTopic(p.progressQuestion)
  if(Object.hasOwn(goals,topic))return topic
 }
 if(m==='qualityUnit'){
  if(/класс|сорт/u.test(norm(question)))return
  return 'qualityUnit'
 }
 if(m==='share')return 'share'
 if(m==='estimate'&&ctx.flags.has('number')&&!ctx.flags.has('money')&&!ctx.flags.has('mass')&&
    !/протеин|влажност|клейковин|сорност|класс|белок/u.test(norm(words)))return 'indicatorMissing'
 if(m==='unknown'&&ctx.topic==='quality'&&!/класс|сорт/u.test(norm(question)))return 'unknown'
 if(m==='several'&&!p.target&&!ctx.allCrops.size&&ctx.flags.has('lots'))return 'several'
 if(!['continue','listen','from','confirmed','resume','several'].includes(m)||
    ctx.flags.has('unknown')||ctx.flags.has('correct')||ctx.flags.has('addressed'))return
 const target=p.target??p.subject
 if(target&&Object.hasOwn(goals,target))return target
}

export function contextExamples(){
 let used=0,fromReview=0,fromExtension=0,eligible=0
 const recent:string[]=[]
 function hint(plan:Plan,history:readonly Spoken[],words:string,question:string){
  if(!data)return
  const ctx=describe(history,words,question)
  const kind=purpose(plan,ctx,words,question)
  if(!kind)return
  eligible++
  const current=new Set(ctx.features)
  const old=history.filter(t=>t.speaker==='assistant').slice(-4).map(t=>norm(t.text))
  let best:ContextRow|undefined,score=-1
  for(const row of data.rows){
   if(row.kind!==kind||recent.includes(row.example)||norm(row.example)===norm(question)||
      old.some(s=>s.includes(norm(row.example))))continue
   const shared=row.features.filter(f=>current.has(f))
   const similarity=shared.length/(row.features.length+current.size-shared.length)
   // Special cases are already restricted to the same dialogue act.
   // Ordinary questions additionally need matching context.
   if(Object.hasOwn(goals,kind)&&kind!=='offer'&&
      (similarity<.25||!shared.some(f=>f.startsWith('s:')||f.startsWith('h:'))))continue
   const value=similarity+(row.from==='review' ? .04 : 0)
   if(value>score){best=row;score=value}
  }
  if(!best)return
  used++
  if(best.from==='review')fromReview++
  if(best.from==='extension')fromExtension++
  recent.push(best.example)
  if(recent.length>3)recent.shift()
  return 'Учебный пример, только манера ответа. Ситуация — '+(best.case||goals[kind])+
    '. Закупщик — «'+best.example+'» В текущем разговоре ответь своими словами, учитывая только его факты. Не продолжай пример.'
 }
 return {hint,metrics:()=>({contextLibrary:data?.rows.length??0,contextEligible:eligible,
   contextExamples:used,contextRevisions:fromReview,contextExtension:fromExtension})}
}

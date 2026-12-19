import {readFileSync,statSync} from 'node:fs'
import {cropIds,questionTopic,type Example} from './conversation-patterns.ts'
import {norm} from './analysis-language.ts'

// This optional index is private to the workstation. Rows contain only
// categorical context and a vetted, generic question from the buyer.
export const libraryFile=new URL('../.runtime/procurement-questions.json',import.meta.url)
type Row={features:string[],topic:string,question:string}
const allowed=new Set(('а если мы сами заберем сколько будет за тонну хотели хотите продать готовы тонн '+
  'что у вас сейчас есть на продажу откуда забирать где склад в каком населенном пункте '+
  'по какой цене про с качеством качеству можете сказать как кто к кому зерну обратиться подскажите '+
  'когда вам лучше перезвонить это ндс или без').split(' '))
export function safeQuestion(s:string){
  return /^[А-ЯЁ][а-яёА-ЯЁ, ]{4,86}\?$/u.test(s)&&!cropIds(s).length&&
    norm(s).slice(0,-1).replaceAll(',','').split(' ').every(w=>allowed.has(w))
}
function subject(q:string){
  if(/к кому .*обратиться/iu.test(q))return 'redirect'
  return questionTopic(q)
}
export function questionRow(example:Example,question:string):Row|undefined{
  if(example.features.length<2||example.shape!=='ask'||!safeQuestion(question))return
  const topic=subject(question)
  if(['offer','place','volume','quality','price','tax','time','redirect'].includes(topic))
    return {features:example.features,topic,question}
}
function valid(value:unknown):value is Row{
  if(!value||typeof value!=='object')return false
  const r=value as Row
  return typeof r.question==='string'&&safeQuestion(r.question)&&subject(r.question)===r.topic&&
    Array.isArray(r.features)&&r.features.length<=80&&r.features.every(k=>typeof k==='string'&&/^[qsh]:[a-zA-Z_]+$/u.test(k))
}
function load():Row[]{
  try{
    const stat=statSync(libraryFile)
    if(!stat.isFile()||stat.size>256000||stat.mode&0o077)return []
    const rows:unknown=JSON.parse(readFileSync(libraryFile,'utf8'))
    return Array.isArray(rows)&&rows.every(valid)?rows:[]
  }catch{return []}
}
const library=load()
export const librarySize=library.length
// Retrieve only after the current subject has been selected independently.
// A weak match, a different goal, or a previous question returns no hint.
export function styleExample(features:string[],target:string|undefined,previous:string,rows:readonly Row[]=library){
  if(!target||!rows.length)return
  const left=new Set(features)
  let score=0,question=''
  for(const row of rows){
    if(row.topic!==target||!valid(row)||norm(row.question)===norm(previous))continue
    const shared=row.features.filter(k=>left.has(k)).length
    const similarity=shared/(left.size+row.features.length-shared)
    if(shared>=2&&similarity>=.3&&similarity>score){
      score=similarity
      question=row.question
    }
  }
  return question||undefined
}

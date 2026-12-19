import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {parseConversations,examples,fit} from './learn-conversation.ts'
import {describe,predict,predictSubject} from '../server/conversation-patterns.ts'
import {livePlan} from '../server/live-conversation.ts'

// Hold out a whole scenario family. Neither the file's dialog numbers nor
// a guessed block size determine the folds. Do not print the source text.
const file=process.env.GLAS_DIALOGUES
assert.ok(file,'Укажите GLAS_DIALOGUES')
const data=readFileSync(file,'utf8').replaceAll('\r','')
const sections=new Map<string,ReturnType<typeof parseConversations>>()
const headings=[...data.matchAll(/^═+[ \t]+(.+?)[ \t]+═+[ \t]*$/gmu)]
for(const [i,header] of headings.entries()){
  const key=header[1].trim().toLowerCase().replace(/\s+/gu,' ')
  const block=data.slice(header.index+header[0].length,headings[i+1]?.index)
  sections.set(key,[...sections.get(key)??[],...parseConversations(block)])
}
assert.ok(sections.size>1,'Для проверки нужно несколько разделов')
const groups=[...sections.values()].map(dialogs=>dialogs.map(lines=>({lines,rows:examples(lines)})))
assert.equal(groups.flat().length,parseConversations(data).length,'Часть диалогов осталась без раздела')

// Best single constant on exactly the accepted subset, for comparison with
// the per-dialog audit. This retrospective upper bound never enters fit().
function counter(){
  const targets=new Map<string,number>()
  let correct=0,used=0,abstained=0
  return {
    add(prediction:string|undefined,target:string){
      if(!prediction){abstained++;return}
      used++
      if(prediction===target)correct++
      targets.set(target,(targets.get(target)??0)+1)
    },
    report(){return {correct,used,abstained,bestConstant:Math.max(0,...targets.values())}}
  }
}
function scores(){
  return {form:counter(),subject:counter(),appliedForm:counter(),appliedSubject:counter()}
}
function report(dialogs:number,replies:number,counts:ReturnType<typeof scores>){
  return {dialogs,replies,...Object.fromEntries(Object.entries(counts).map(([k,v])=>[k,v.report()]))}
}

const total=scores()
const folds=groups.map((heldOut,i)=>{
  const train=fit(groups.filter((_,k)=>k!==i).flat().map(x=>x.rows))
  const fold=scores()
  let replies=0
  for(const {lines,rows} of heldOut){
    for(const [j,row] of rows.entries()){
      const at=2*j+1,prefix=lines.slice(0,at+1)
      const question=prefix.findLast(l=>l.speaker==='assistant'&&l.text.includes('?'))?.text??''
      const words=lines[at].text,previous=lines[at-2]?.text??''
      const {features}=describe(prefix,words,question)
      assert.deepEqual(features,row.features)
      const form=predict(train,features)?.shape
      const subject=predictSubject(train,features)?.topic
      const plan=livePlan(prefix,words,question,previous,'Europe/Moscow',train)
      if(plan.shape)assert.equal(plan.shape,form)
      if(plan.subject)assert.equal(plan.subject,subject)
      const target=row.shape==='ask'?row.topic:row.shape
      for(const stats of [fold,total]){
        stats.form.add(form,row.shape)
        stats.subject.add(subject,target)
        stats.appliedForm.add(plan.shape,row.shape)
        stats.appliedSubject.add(plan.subject,target)
      }
      replies++
    }
  }
  return {section:i+1,...report(heldOut.length,replies,fold)}
})
const all=report(groups.flat().length,folds.reduce((sum,f)=>sum+f.replies,0),total)
console.log(JSON.stringify({folds,all},null,2))

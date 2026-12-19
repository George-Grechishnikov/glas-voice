import test from 'node:test'
import assert from 'node:assert/strict'
import {adaptedFor,adapt,validateAdapter} from '../server/adapt.ts'
import {baseProfile,conversationFor} from '../server/live-conversation.ts'
import {changeSchema,emptyBook,eligible,review,reviewTurns} from '../server/training.ts'
import {questionTopic} from '../server/conversation-patterns.ts'
import {partition,splitExamples} from '../scripts/export-wording.ts'
import {Problem} from '../server/domain.ts'
import type {State} from '../shared.ts'

test('Данные о звонке, ответы и произвольные инструкции нельзя подмешать в оценку',()=>{
 assert.ok(!changeSchema.safeParse({action:'label',revision:'',index:-1,label:'stop'}).success)
 assert.throws(()=>validateAdapter(baseProfile,[]))
 assert.throws(()=>adapt(baseProfile,[]))
 assert.equal(emptyBook().active,undefined)
})

// Replay human input from the local archive only. All training and labels
// live in memory. Never send a POST, modify a call or activate a version.
if(process.env.GLAS_TEST_HISTORY==='1')test('Локальные оценки · изоляция звонков, повторный запрос, откат, отзыв и защита правил',async()=>{
 const r=await fetch('http://127.0.0.1:4343/api/state',{redirect:'error',signal:AbortSignal.timeout(6000)})
 assert.ok(r.ok)
 const s:State=await r.json()
 const before=JSON.stringify(s.calls),original=JSON.stringify(baseProfile)
 const rows=s.calls.filter(eligible).flatMap(c=>reviewTurns(c).map(t=>({c,t})))
 const offer=rows.find(({t})=>t.allowed.includes('offer')&&questionTopic(t.assistant)==='offer')
 const crop=rows.find(({c,t})=>c.id!==offer?.c.id&&t.features.includes('s:crop')&&t.allowed.includes('place'))
 assert.ok(offer&&crop)
 const b=emptyBook()
 const first=review(b,offer.c)
 const change={action:'label' as const,index:offer.t.index,label:'offer' as const,revision:first.revision}
 assert.ok(!changeSchema.safeParse({...change,reply:offer.t.assistant}).success)
 assert.ok(!changeSchema.safeParse({...change,label:'stop'}).success)
 assert.throws(()=>review(b,offer.c,{...change,label:'tax'}),Problem)
 assert.equal(review(b,offer.c,change).canTrain,false)
 assert.throws(()=>review(b,offer.c,change),Problem)
 assert.throws(()=>review(b,offer.c,{action:'train',revision:review(b,offer.c).revision}),Problem)
 // The next step for a named crop with no collection point is sourced
 // from the existing procurement policy, never from the generated answer.
 const saved=review(b,crop.c,{action:'label',index:crop.t.index,label:'place',revision:review(b,crop.c).revision})
 assert.equal(saved.calls,2)
 assert.equal(saved.canTrain,true)
 assert.equal(b.active,undefined)
 const originalAnswer={context:crop.t.user,answer:crop.t.assistant}
 const editing={action:'wording' as const,index:crop.t.index,revision:saved.revision}
 assert.equal(changeSchema.safeParse({...editing,example:originalAnswer}).success,false)
 assert.throws(()=>review(b,crop.c,{...editing,example:{...originalAnswer,reviewed:true}}),Problem)
 // Exercise the file format with existing de-identified snippets in memory.
 // These are not human labels and are never exported to disk.
 const row={...originalAnswer,reviewed:true as const,group:b.rows[1].group,index:crop.t.index}
 const preview=splitExamples([row,row])
 assert.equal(preview.duplicates,1)
 const file=preview.parts[partition(row.group)]
 assert.equal(file.length,1)
 assert.deepEqual(Object.keys(JSON.parse(file[0])),['messages'])
 assert.deepEqual(JSON.parse(file[0]).messages.map((x:{role:string})=>x.role),['user','assistant'])
 assert.ok(!file[0].includes(row.group))
 assert.equal(b.wordings,undefined)
 const active=review(b,crop.c,{action:'train',revision:saved.revision})
 assert.equal(active.version,1)
 assert.equal(active.score?.folds,2)
 assert.equal(active.score?.items,2)
 assert.ok(b.active)
 const trained=JSON.parse(JSON.stringify(b))
 assert.notDeepEqual(trained.active.adapter.subject,baseProfile.subject)
 assert.doesNotMatch(JSON.stringify(trained),/[а-яё]/iu)
 for(const {c,t} of [offer,crop]){
  assert.ok(!JSON.stringify(trained).includes(c.id))
  const choose=adaptedFor(baseProfile,trained.active.adapter)
  assert.ok(choose(t.features,t.move))
  assert.equal(choose(t.features,'stop'),undefined)
  assert.equal(choose(t.features,'identity'),undefined)
  const p=s.campaigns.find(p=>p.id===c.campaignId)!
  assert.ok(p)
  const prefix=c.transcript.slice(0,t.index+1)
  const q=prefix.findLast(l=>l.speaker==='assistant'&&l.text.includes('?'))?.text??''
  const plan=conversationFor(p.config,choose)(t.user,q,'',prefix,true)
  assert.ok(plan?.move)
  assert.equal(plan.shape,'ask')
  assert.equal(plan.target,c.id===crop.c.id?'place':'offer')
 }
 const undone=review(b,crop.c,{action:'undo',revision:active.revision})
 assert.equal(undone.version,0)
 assert.equal(undone.canUndo,false)
 assert.equal(undone.count,2)
 const again=review(b,crop.c,{action:'train',revision:undone.revision})
 assert.equal(again.version,2)
 const revoked=review(b,crop.c,{action:'label',revision:again.revision,index:crop.t.index,label:null})
 assert.equal(revoked.count,1)
 assert.equal(revoked.version,0)
 assert.equal(JSON.stringify(baseProfile),original)
 assert.equal(JSON.stringify(s.calls),before)
})

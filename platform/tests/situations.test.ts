import {test} from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {examples,parseConversations} from '../scripts/learn-conversation.ts'
import {loadSituations,matchStyle,situationGuide} from '../server/situations.ts'
import {baseProfile} from '../server/live-conversation.ts'
import type {Config} from '../shared.ts'

const path=process.env.GLAS_DIALOGUES
test('Агроцентр · локальные примеры влияют на подачу без подстановки чужого ответа',{skip:!path},()=>{
 const dialogs=parseConversations(readFileSync(path!,'utf8'))
 const groups=dialogs.map(examples)
 const config:Config=JSON.parse(readFileSync(new URL('../server/procurement.json',import.meta.url),'utf8'))
 config.phone.voice='eva'
 const guide=situationGuide(config)
 assert.equal(dialogs.length,baseProfile.dialogs)
 assert.equal(groups.flat().length,baseProfile.replies)
 if(process.env.GLAS_TEST_SITUATIONS)assert.deepEqual(loadSituations(),groups)
 const hints=new Set<string>()
 for(const [index,d] of dialogs.entries()){
  const elsewhere=groups.filter((_,k)=>k!==index)
  for(let i=1;i<d.length;i+=2){
   const q=d.slice(0,i).findLast(l=>l.speaker==='assistant'&&l.text.includes('?'))?.text??''
   const plan=guide.focus(d[i].text,q,d[i-2]?.text??'',d.slice(0,i+1),true)
   assert.ok(plan?.move)
   assert.doesNotMatch(plan.instructions,/Пример интонации закупщика из другого разговора/u)
   const {features,shape,topic}=groups[index][(i-1)/2]
   const hint=matchStyle(features,shape==='ask'?topic:undefined,shape,elsewhere)
   if(hint){
    assert.doesNotMatch(hint,/[\d@«»]/u)
    hints.add(hint)
   }
   assert.equal(matchStyle(features,topic,shape,[groups[index]]),undefined)
  }
 }
 assert.ok(hints.size>1)
 if(process.env.GLAS_TEST_SITUATIONS){
  const n=guide.metrics()
  assert.ok(n.similarSituations&&n.situationsConsidered&&n.similarSituations<n.situationsConsidered)
 }
})

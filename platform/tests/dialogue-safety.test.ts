import {test} from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {isDoNotCall,isNonTarget} from '../server/analysis.ts'
import {asksBuyer,unavailableMessenger} from '../server/commercial.ts'

// Optional, local-only checks on the supplied examples. Ignore the cards,
// never log utterances, and keep the examples out of runtime and storage.
const source=process.env.GLAS_DIALOGUES
if(source){
  const examples=readFileSync(source,'utf8').split(/^(?=\d\d\. )/mu).slice(1).map(block=>{
    const id=Number(block.slice(0,2))
    const turns=Array.from(block.matchAll(/^(\S+): (.+)$/gmu),([,role,text])=>({user:role==='Собеседник',text}))
    return {id,turns}
  })
  const callers=examples.flatMap(({id,turns})=>turns.filter(t=>t.user).map(t=>({id,text:t.text})))
  const matches=(fn:(text:string)=>boolean)=>callers.filter(t=>fn(t.text)).map(t=>t.id)

  test('Локальные диалоги · запрет звонков, ошибочный номер и отказ от переписки различаются',()=>{
    assert.deepEqual(examples.map(t=>t.id),Array.from({length:50},(_,i)=>i+1))
    assert.equal(callers.length,197)
    assert.deepEqual(matches(isDoNotCall),[40,43,44,46,49])
    assert.deepEqual(matches(isNonTarget),[41,42])
    const parts=callers.find(t=>t.id===41)!.text.split('.').filter(Boolean)
    assert.equal(parts.length,2)
    assert.equal(parts.some(isNonTarget),false)
  })

  test('Локальные диалоги · просьба о расчёте отличима от встречного вопроса даже по короткой цитате',()=>{
    assert.deepEqual(matches(asksBuyer),[22])
    const request=callers.filter(t=>t.id===22)[1].text
    assert.equal(asksBuyer(request.split(',')[0]),true)
  })

  test('Локальные диалоги · блокируются только исходящие предложения и запросы контакта',()=>{
    const offers=new Set([1,2,3,4,5,6,7,8,9,10,11,12,13,14,15,16,17,18,20,24,26,27,28,36,37,38,39,40,44,50])
    const followups=new Set([7,12,36])
    let checked=0
    for(const {id,turns} of examples){
      for(const [index,turn] of turns.entries()){
        if(turn.user)continue
        const remaining=turns.length-1-index
        const blocked=offers.has(id)&&remaining===2||followups.has(id)&&remaining===4
        const notice=unavailableMessenger(turn.text,turns[index-1]?.text)
        assert.equal(Boolean(notice),blocked,`№${id}, реплика ${index+1}`)
        if(notice)assert.equal(unavailableMessenger(notice),undefined)
        if(followups.has(id)&&remaining===2)
          assert.equal(Boolean(unavailableMessenger(turn.text)),id===12)
        checked++
      }
    }
    assert.equal(checked,247)
  })
}

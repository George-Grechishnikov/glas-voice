import test from 'node:test'
import assert from 'node:assert/strict'
import {existsSync,readFileSync} from 'node:fs'
import {IntroState,QuestionHistory} from '../../sip-lab/voice/intro-state.ts'
import {readExamples} from '../server/giga-examples.ts'
import {situationGuide} from '../server/situations.ts'
import type {Spoken} from '../server/conversation-patterns.ts'
import type {Config} from '../shared.ts'

const configUrl=new URL('../server/procurement.json',import.meta.url)
const replay=new URL('../.runtime/giga-context/replay.json',import.meta.url)
const config:Config=JSON.parse(readFileSync(configUrl,'utf8'))
config.phone.voice='eva'

test('В контекст GigaChat не попадают непроверенные файлы и правки других сценариев',()=>{
  assert.equal(readExamples(configUrl),undefined)
  const other=situationGuide({...config,instructions:''})
  assert.deepEqual(other.metrics(),{})
})

test('Архив звонков · не более одного проверенного примера за ход, без изменения задачи и переноса между звонками',
 {skip:!existsSync(replay)&&'Нет локального архива'},()=>{
  const data=readExamples()
  assert.ok(data)
  assert.ok(data.rows.length>0&&data.rows.every(row=>!/[0-9@]|https?:|sip:/iu.test(row.example+row.case)))
  const calls:{items:{role:Spoken['speaker'],content:string}[]}[]=JSON.parse(readFileSync(replay,'utf8'))
  let used=0
  for(const {items} of calls){
    const enabled=situationGuide(config),control=situationGuide(config,undefined,false)
    const history:Spoken[]=[],intro=new IntroState(),questions=new QuestionHistory()
    let prior='',count=0
    assert.equal(enabled.metrics().contextExamples,0)
    for(const {role,content} of items){
      history.push({speaker:role,text:content})
      if(role==='assistant'){intro.confirm(content);questions.confirm(content);continue}
      const args=[content,questions.lastHeard,prior,history,intro.disclosed] as const
      const plan=enabled.focus(...args),base=control.focus(...args)
      assert.equal(plan?.move,base?.move)
      const hints=plan?.instructions.split('\n').filter(l=>l.startsWith('Учебный пример,'))??[]
      assert.ok(hints.length<=1)
      if(hints.length){
        assert.ok(intro.disclosed&&plan&&!('localReply' in plan)&&'endAfterReply' in plan&&!plan.endAfterReply)
        assert.ok(data.rows.some(row=>hints[0].includes('«'+row.example+'»')))
        count++
      }
      assert.equal(plan?.instructions.replace(/\nУчебный пример,[^\n]*/u,''),base?.instructions)
      assert.equal(enabled.metrics().contextExamples,count)
      prior=content
    }
    used+=count
  }
  assert.ok(used>0)
})

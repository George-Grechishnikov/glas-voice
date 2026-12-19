import assert from 'node:assert/strict'
import {existsSync,readFileSync} from 'node:fs'
import test from 'node:test'
import {recipientQuestion} from '../../sip-lab/voice/intro-state.ts'
import {numberedConversations} from '../scripts/learn-conversation.ts'
import {classifyRecipient} from '../server/recipient.ts'
import {situationGuide} from '../server/situations.ts'
import {campaignVoices,type Config} from '../shared.ts'

// Use only the supplied supplier turns. The cards and private script
// never appear in assertion messages, the request history, or test data in Git.
const source=new URL('../.runtime/giga-context/source-051-100.txt',import.meta.url)
const config:Config=JSON.parse(readFileSync(new URL('../server/procurement.json',import.meta.url),'utf8'))
test('Проверка адресата · явные предложения и причины завершить разговор различаются', {
  skip:!existsSync(source)&&'Нет локального продолжения диалогов',
},()=>{
  const dialogs=numberedConversations(readFileSync(source,'utf8'))
  assert.deepEqual(dialogs.map(({id})=>id),Array.from({length:50},(_,i)=>51+i))
  for(const voice of campaignVoices)for(const clean of [false,true]){
    const c={...config,phone:{...config.phone,voice}}
    const simplify=(s:string)=>clean?s.replace(/[.,!?…]+/gu,''):s
    const wrong:number[]=[]
    for(const {id,lines} of dialogs){
      for(const line of lines)
        if(line.speaker==='user'&&classifyRecipient(simplify(line.text))==='wrong')wrong.push(id)
      const {focus,metrics}=situationGuide(c)
      const line={...lines[1],text:simplify(lines[1].text)}
      const reply=focus(line.text,recipientQuestion,'',[line],true,true)
      const label='№'+id
      assert.ok(reply?.move,label)
      if(id===100||id===91||id===93||id===99){
        assert.equal(reply.move,id===100?'recipientWrong':'recipientUnknown',label)
        assert.ok('localReply' in reply&&reply.endAfterReply,label)
        assert.equal(metrics().contextExamples,0,label)
      }else if(id===92){
        assert.ok(reply.move==='recipientRedirect'&&!reply.endAfterReply,label)
      }else if(id===94){
        assert.equal(reply.move,'stop',label)
      }else if(id===95){
        assert.equal(reply.move,'identity',label)
        const next={...lines[3],text:simplify(lines[3].text)}
        const exit=focus(next.text,recipientQuestion,line.text,[line,lines[2],next],true,true)
        assert.ok(exit?.move==='recipientUnknown'&&exit.endAfterReply,label)
      }else if(id===98){
        assert.ok(reply.move==='recipientClarify'&&!reply.endAfterReply,label)
        const next={...lines[3],text:simplify(lines[3].text)}
        assert.equal(focus(next.text,lines[2].text,line.text,[line,lines[2],next],true,true)?.move,'stop',label)
      }else if(id===85||id===89){
        assert.ok(reply.move==='time'||reply.move==='close',label)
      }else{
        assert.ok(!('localReply' in reply)&&reply.move!=='openingReply'&&!reply.endAfterReply,label)
      }
    }
    assert.deepEqual(wrong,[100])
  }
})

import {test} from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {QuestionHistory} from '../../sip-lab/voice/intro-state.ts'
import {parseConversations} from '../scripts/learn-conversation.ts'
import {livePlan} from '../server/live-conversation.ts'

const source=process.env.GLAS_DIALOGUES
if(source){
  // Keep the full spoken turns through the caller's current line. As in
  // campaign.ts, a statement does not replace the last question heard.
  const terminal:number[]=[]
  const moves=parseConversations(readFileSync(source,'utf8')).map((lines,index)=>{
    const questions=new QuestionHistory()
    const path:string[]=[]
    for(let i=1;i<lines.length;i+=2){
      questions.confirm(lines[i-1].text)
      const history=lines.slice(0,i+1)
      const plan=livePlan(history,lines[i].text,questions.lastHeard,lines[i-2]?.text??'','Europe/Moscow')
      assert.equal(plan.allowEnd,false)
      assert.doesNotMatch(plan.instructions,/end_?call|TOOLCALLSTART/iu)
      if(plan.endAfterReply){
        assert.equal(i,lines.length-2,'Ранний отбой в диалоге №'+(index+1))
        terminal.push(index+1)
      }
      path.push(plan.move)
    }
    return path
  })

  test('Локальные диалоги · проверка адресата не означает просьбу перезвонить',()=>{
    for(const id of [4,19,34])assert.notEqual(moves[id-1][0],'time',`№${id}`)
    assert.equal(moves[18][1],'time')
  })
  test('Локальные диалоги · согласие после обсуждения следующего шага завершает опрос',()=>{
    for(const id of [21,22,23,25,29,30,32]){
      assert.equal(moves[id-1].at(-1),'close',`№${id}`)
      assert.ok(terminal.includes(id))
    }
  })
  test('Локальные диалоги · у цены, чужой ставки, минимума и продажи целиком разные условия',()=>{
    assert.equal(moves[13][1],'correction')
    assert.equal(moves[14][0],'correction')
    assert.equal(moves[17][0],'share')
    assert.equal(moves[19][3],'tax')
    assert.equal(moves[20][1],'calculate')
    assert.equal(moves[21][1],'calculate')
    assert.deepEqual(moves[22].slice(1,3),['floor','limit'])
    assert.equal(moves[23][1],'bid')
    assert.equal(moves[24][1],'delivery')
    assert.equal(moves[26][2],'askTax')
    assert.equal(moves[27][1],'whole')
    assert.equal(moves[28][1],'range')
  })
  test('Локальные диалоги · инициатива написать остаётся за продавцом',()=>{
    assert.equal(moves[11].at(-1),'wait')
  })
  test('Локальные диалоги · подхватить доступные сведения и не требовать недостающих',()=>{
    assert.equal(moves[5][1],'estimate')
    assert.equal(moves[7][1],'offered')
    assert.equal(moves[38][1],'defer')
  })
  test('Локальные диалоги · после двух попыток расслышать собеседника опрос прекращается',()=>{
    assert.deepEqual(moves[47].slice(1),['hearing','hearing','close'])
  })
  test('Локальные диалоги · единица цены сама по себе не означает объём партии',()=>{
    assert.equal(moves[26][1],'sum')
  })
  test('Локальные диалоги · запрет звонков важнее вопросов и согласия на другой канал',()=>{
    assert.equal(moves.length,50)
    assert.equal(moves.flat().length,197)
    assert.deepEqual(moves.flatMap((path,i)=>path.filter(move=>move==='stop').map(()=>i+1)),[40,43,44,46,49])
    assert.equal(moves[44][0],'identity')
    assert.equal(moves[45][0],'source')
    assert.equal(moves[49].at(-1),'time')
  })
}

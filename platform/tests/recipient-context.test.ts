import {test} from 'node:test'
import assert from 'node:assert/strict'
import {existsSync,readFileSync} from 'node:fs'
import {IntroState,QuestionHistory,recipientQuestion} from '../../sip-lab/voice/intro-state.ts'
import {RecipientCheck} from '../server/recipient-live.ts'
import {situationGuide} from '../server/situations.ts'
import {campaignVoices,type Config,type Line} from '../shared.ts'

// Keep the recorded exchange on this Mac. Replay the prefix that the
// assistant actually heard, without exposing supplier text in test output.
const archive=new URL('../.runtime/giga-context/primaryVoice-replay.json',import.meta.url)
const config:Config=JSON.parse(readFileSync(new URL('../server/procurement.json',import.meta.url),'utf8'))
if(existsSync(archive)){
  const lines:Line[]=JSON.parse(readFileSync(archive,'utf8'))
  const [opening,answer,business,agreement,employee,confirmation,offer]=lines
  for(const voice of campaignVoices){
    test(voice+' · после личного согласия с приветствием сразу обсуждаем предложение',()=>{
      const heard=new QuestionHistory(),intro=new IntroState()
      heard.confirm(opening.text)
      intro.confirm(opening.text)
      assert.equal(heard.lastHeard,recipientQuestion)
      assert.ok(intro.disclosed)
      // The guard is stateful. Feed each actually heard proposal to a
      // fresh context to prove both skipped questions would be rejected.
      for(const proposal of [business,employee,offer]){
        const {focus}=situationGuide({...config,phone:{...config.phone,voice}})
        const plan=focus(answer.text,heard.lastHeard,'',lines.slice(0,2),intro.disclosed,true)
        assert.ok(plan?.move==='openingReply'&&plan.target==='offer')
        assert.equal(plan.guard(proposal.text)===proposal.text,proposal===offer)
      }
    })
    test(voice+' · согласие зависит от того, какой вопрос уже прозвучал',()=>{
      const interrupted=new RecipientCheck()
      interrupted.next(answer.text,'',voice,true)
      assert.equal(interrupted.verified,false)
      const check=new RecipientCheck()
      const next=check.next(agreement.text,business.text,voice,true)
      assert.ok(next&&next!=='openingReply'&&next.move==='recipientCheck')
      assert.equal(check.verified,false)
      assert.equal(check.next(confirmation.text,employee.text,voice,true),'openingReply')
      assert.equal(check.verified,true)
    })
  }
}

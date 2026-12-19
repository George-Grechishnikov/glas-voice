import assert from 'node:assert/strict'
import {EventEmitter} from 'node:events'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import test from 'node:test'
import {setImmediate as tick} from 'node:timers/promises'
import type {State} from '../shared.ts'
import {procurementOpening,yandexInstructions} from '../server/dialogue.ts'
import {endConversation,isDoNotCall} from '../server/refusal-language.ts'
import {situationGuide} from '../server/situations.ts'
import {livePlan} from '../server/live-conversation.ts'
import {supplierSpeech} from '../server/commercial.ts'
import {conduct,type Options} from '../../sip-lab/voice/campaign.ts'
import {declineReply} from '../../sip-lab/voice/intro-state.ts'
import {readPhraseBank} from '../../sip-lab/voice/omni.ts'
import type {SpeechEvents,SttPort} from '../../sip-lab/voice/speechkit.ts'
import {localCapture} from '../../sip-lab/voice/speechkit-bench.ts'
import {introductionFor} from '../../sip-lab/voice/local-profile.ts'
import {TextDialog} from '../../sip-lab/voice/yandex-dialog.ts'

// Use the same privately selected call as refusal-language.test.ts. No
// transcript, phone, call ID or voice samples are kept in the repository.
const target=process.env.GLAS_TEST_REFUSAL_CALL
if(target)test('Отказ в разговоре о ячмене · только локальное прощание и отбой после звука',async t=>{
  const res=await fetch('http://127.0.0.1:4343/api/state',{redirect:'error',signal:AbortSignal.timeout(6000)})
  assert.ok(res.ok)
  const state:State=await res.json()
  const call=state.calls.find(c=>c.id===target)
  assert.ok(call?.ended&&call.recording&&call.durationMs)
  const config=state.campaigns.find(c=>c.id===call.campaignId)?.config
  assert.ok(config&&config.phone.voice==='omni')
  const history=call.transcript.filter(l=>l.source!=='local')
  const last=history.findLast(l=>l.speaker==='user')
  assert.ok(last&&last.ms===93905)
  const refusal=last.text
  const offer=history.find(l=>l.speaker==='user'&&l.ms===24392)?.text
  assert.ok(offer)
  const question=history.findLast(l=>l.speaker==='assistant'&&l.ms<last.ms)?.text
  assert.ok(question)
  assert.equal(isDoNotCall(refusal),false)
  assert.equal(endConversation(offer),false)
  const {focus}=situationGuide(config)
  let prior='',heard=''
  for(const [index,line] of history.entries()){
    if(line===last)break
    if(line.speaker==='assistant'){heard=line.text;continue}
    const plan=focus(line.text,heard,prior,history.slice(0,index+1),true,true)
    assert.notEqual(plan?.move,'decline')
    prior=line.text
  }
  const turn=focus(refusal,question,prior,history,true,true)
  assert.ok(turn&&'localReply' in turn&&turn.endAfterReply)
  assert.equal(turn.move,'decline')
  assert.equal(turn.localReply,'До свидания!')
  assert.equal(turn.guard(question),declineReply)
  assert.equal(turn.instructions,'')
  assert.ok(!('backup' in turn))
  assert.equal(situationGuide(config).focus(refusal,'','',[],false,true)?.move,'decline')
  const plain=livePlan(history,refusal,question,prior,config.phone.timezone)
  assert.ok(plain.endAfterReply)
  assert.equal(plain.guard(question),declineReply)
  assert.equal(plain.guard(question),'')
  const capture=localCapture(call.durationMs)
  const goodbye=readPhraseBank('mlx').get(declineReply)
  assert.ok(capture&&goodbye)
  const start=capture.clock.findIndex(ms=>ms>=last.ms)
  assert.equal(capture.clock[start],last.ms)
  const audio=capture.audio.subarray(start)
  const dir=mkdtempSync(join(tmpdir(),'decline-live-'))
  t.mock.timers.enable({apis:['setTimeout']})
  const abort=new AbortController(),marks:string[]=[],rendered:string[]=[]
  const phone=Object.assign(new EventEmitter(),{
    readyState:1,bufferedAmount:0,
    send(value:string|Buffer){
      if(typeof value==='string'&&value.startsWith('MARK_MEDIA '))marks.push(value.split(' ')[1])
    },
    close(){this.readyState=3},terminate(){this.close()}
  })
  let bus!:SpeechEvents,requests=0
  const stt:SttPort={listen(events){bus=events},push(){},finish(){},close(){},metrics(){return {}}}
  const opts:Options={id:'local',callerId:'local',voice:'omni',giga:true,speechkit:true,signal:abort.signal,tools:[],
    instructions:yandexInstructions(config),openingNotice:procurementOpening(config),
    verifyRecipient:true,stopRequested:isDoNotCall,endConversation,turnFocus:situationGuide(config).focus,
    speechGuard:(text,user)=>supplierSpeech(text,user,'omni'),onTool:async()=>assert.fail(),onEvent(){},
    recordingPath:join(dir,'test.wav')}
  const api=new TextDialog(opts.instructions,[],async()=>{requests++;assert.fail()},
    introductionFor('omni')+' '+opts.openingNotice,'omni')
  const task=conduct(opts,phone as unknown as Parameters<typeof conduct>[1],api.asSocket(),{
    async render(text){rendered.push(text);assert.equal(text,declineReply);return goodbye},cancelPending(){}
  },stt)
  t.after(async()=>{
    abort.abort()
    api.close()
    t.mock.timers.tick(1001)
    await task
    rmSync(dir,{recursive:true,force:true})
  })
  phone.emit('message',audio,true)
  bus.start('last',0,0)
  bus.confirmed?.('last')
  bus.stop('last',audio.length/8,audio.length/8)
  bus.final('last',refusal)
  await tick()
  assert.equal(requests,0)
  assert.deepEqual(rendered,[declineReply])
  assert.ok(marks.length)
  assert.equal(phone.readyState,1)
  for(const id of marks)phone.emit('message',Buffer.from('MEDIA_MARK_PROCESSED '+id),false)
  t.mock.timers.tick(451)
  await tick()
  t.mock.timers.tick(501)
  const result=await task
  assert.equal(result.metrics.reason,'end_call')
  assert.equal(requests,0)
  assert.deepEqual(result.transcript.filter(l=>l.speaker==='assistant').map(l=>l.text),[declineReply])
  assert.ok(result.transcript.some(l=>l.speaker==='user'&&l.text===refusal))
})

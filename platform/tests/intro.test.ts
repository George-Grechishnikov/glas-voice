import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {resolve} from 'node:path'
import test from 'node:test'
import {continuation,IntroPlayback,opening} from '../../sip-lab/voice/intro.ts'
import {pcma} from '../../sip-lab/voice/pcma.ts'
import {phoneVad} from '../../sip-lab/voice/profiles.ts'
import type {State} from '../shared.ts'
import {campaignVoices,maleVoice} from '../shared.ts'

test('Вводная фраза выбирается по голосу только для продолжения вступления',()=>{
  assert.doesNotMatch(opening,/остановил/iu)
  for(const voice of campaignVoices){
    const text=continuation(voice)
    const masculine=maleVoice(voice)
    assert.match(text,masculine?/на чём я остановился\?/u:/на чём я остановилась\?/u)
    assert.doesNotMatch(text,masculine?/остановилась/u:/остановился/u)
    assert.match(text,/запрете звонить/u)
  }
})

// Explicit opt-in. The right channel contains only packets actually
// acknowledged by Asterisk. No generated audio, fabricated speech or network
// outside the existing local application is used to exercise this guard.
if(process.env.GLAS_TEST_CALL_STARTED)test('Реальный обрыв вступления · подсказка возможна только один раз и после звука',async t=>{
  const res=await fetch('http://127.0.0.1:4343/api/state',{redirect:'error',signal:AbortSignal.timeout(6000)})
  assert.ok(res.ok)
  const state:State=await res.json()
  const call=state.calls.find(c=>c.started===process.env.GLAS_TEST_CALL_STARTED&&c.source==='platform'&&c.ended)
  assert.ok(call?.recording&&/^[a-f0-9-]{36}$/i.test(call.id))
  // OmniVoice publishes the complete, audible prefix even on a cut. Only
  // the remainder is a gap. Replay the whole first turn in this case.
  const start=call.metrics.firstAudioMs
  const cut=call.metrics.introCutMs
  const intro=call.transcriptState?.gaps.find(g=>g.speaker==='assistant'&&g.reason==='interrupted'&&
    (g.ms===start||typeof start==='number'&&typeof cut==='number'&&g.ms>=start&&g.endMs===start+cut))
  if(!intro)return t.skip('В этой записи нет обрыва первой реплики')
  assert.ok(typeof start==='number')
  const user=call.transcript.find(l=>l.speaker==='user'&&l.ms+phoneVad.prefix_padding_ms>start&&l.ms<intro.endMs)
  if(!user)return t.skip('Нет времени начала реплики собеседника')
  const callerAt=user.ms+phoneVad.prefix_padding_ms
  const wav=readFileSync(resolve(import.meta.dirname,'../.runtime/audio',call.id+'.wav'))
  assert.equal(wav.toString('ascii',0,4),'RIFF')
  assert.equal(wav.readUInt16LE(22),2)
  assert.equal(wav.readUInt32LE(24),8000)
  assert.equal(wav.readUInt16LE(34),16)
  assert.equal(wav.toString('ascii',36,40),'data')
  const table=new Map(Array.from(pcma,(sample,byte)=>[sample,byte]))
  const replay=new IntroPlayback()
  let samples=0
  const frame=Buffer.alloc(160)
  for(let i=start*8;i<intro.endMs*8;i++){
    const sample=wav.readInt16LE(44+4*i+2)
    if(!sample)continue
    const byte=table.get(sample)
    assert.ok(byte!=null)
    frame[samples++%frame.length]=byte
    if(samples%frame.length===0)replay.confirm((i+1-frame.length)/8,frame)
  }
  const playedMs=samples/8
  assert.ok(playedMs>0)
  assert.equal(new IntroPlayback().interrupted(playedMs,callerAt),false)
  assert.equal(replay.interrupted(playedMs,callerAt),true)
  assert.equal(replay.interrupted(playedMs,callerAt),false)
  t.diagnostic('Подтверждённое вступление — '+playedMs+' мс. Повторный сигнал отброшен.')
})

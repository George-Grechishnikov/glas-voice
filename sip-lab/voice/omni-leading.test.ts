import assert from 'node:assert/strict'
import {existsSync,readFileSync} from 'node:fs'
import {join} from 'node:path'
import test from 'node:test'
import {readPhraseBank,shortenPhoneLead,trimLead} from './omni.ts'
import {hasSound} from './pcma.ts'

const frame=80 // 10 ms PCMA
function onset(audio:Buffer) {
  for(let i=0;i+frame<=audio.length;i+=frame)
    if(hasSound(audio.subarray(i,i+frame)))return i
  return -1
}

test('OmniVoice · сокращение вдоха сохраняет тихое начало слова и весь хвост',t=>{
  const dir=join(import.meta.dirname,'../.runtime/omnivoice')
  const clips=[...readPhraseBank('mlx').values()]
  for(const name of ['greeting.alaw','response.alaw']){
    const file=join(dir,name)
    if(existsSync(file))clips.push(readFileSync(file))
  }
  if(!clips.length)return t.skip('Нет локальных проб OmniVoice')
  let shortened=0
  for(const raw of clips){
    const clip=trimLead(raw),copy=Buffer.from(clip)
    const out=shortenPhoneLead(clip),removed=clip.length-out.length
    assert.deepEqual(clip,copy)
    assert.deepEqual(out,copy.subarray(removed))
    assert.deepEqual(shortenPhoneLead(out),out)
    if(!removed)continue
    shortened++
    assert.ok(removed>=20*frame&&removed<=8000)
    assert.ok(onset(out)>=6*frame)
    assert.equal(onset(out)+removed,onset(clip))
    // Never cut if the clip ends before the first active speech frame.
    const prefix=clip.subarray(0,onset(clip))
    assert.deepEqual(shortenPhoneLead(prefix),prefix)
  }
  t.diagnostic('Проверено '+clips.length+' озвучек, сокращено вступлений '+shortened)
})

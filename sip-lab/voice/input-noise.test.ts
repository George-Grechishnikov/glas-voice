import assert from 'node:assert/strict'
import test from 'node:test'
import {PhoneInput} from './input.ts'
import {pcma} from './pcma.ts'
import {archive,localCapture} from './speechkit-bench.ts'
import {SpeechFrames} from './speechkit.ts'

// Only local recordings. No transcription requests, speech literals or
// generated waveforms. The two sources use different audio clocks.
function filter(audio:Buffer,playing:Uint8Array) {
  const gate=new PhoneInput(),parts:Buffer[]=[]
  let samples=0
  for(let i=0;i<audio.length;i+=160){
    const chunk=audio.subarray(i,i+160)
    const output=gate.push(chunk,!!playing[i/160])
    samples+=output.length
    assert.ok(i+chunk.length-samples<7*160)
    parts.push(output)
  }
  parts.push(gate.finish())
  const result=Buffer.concat(parts)
  assert.equal(result.length,audio.length)
  return result
}

const power=(b:Buffer)=>b.reduce((sum,k)=>sum+pcma[k]**2,0)/b.length/32768**2

test('На исходной записи сохранены короткие и тихие слова по меткам распознавания',t=>{
  const track=archive()
  if(!track)return t.skip('Нет локальной дорожки и меток слов')
  const clean=filter(track.audio,track.playing)
  let tested=0,quiet=0,short=0
  for(const {ms,endMs} of track.finals.flatMap(f=>f.words)){
    if(endMs<=ms)continue
    const before=power(track.audio.subarray(ms*8,endMs*8))
    // Same acoustic floor and retention criterion as check-input.ts.
    // A word timestamp can point at a gap with no audible signal.
    if(before<10**(-48/10))continue
    const after=power(clean.subarray(ms*8,endMs*8))
    assert.ok(after>=before*10**(-6/10),'Ослаблен отмеченный участок речи')
    tested++
    if(before<10**(-30/10))quiet++
    if(endMs-ms<=200)short++
  }
  assert.ok(tested&&quiet&&short)
  t.diagnostic(`Проверено участков ${tested}, тихих ${quiet}, коротких ${short}`)
})

test('После паузы слабый фрагмент не отменяет ответ, обе реплики остаются',t=>{
  const track=localCapture(18752)
  if(!track)return t.skip('Нет локальной записи')
  const {audio,playing,clock}=track
  const clean=filter(audio,playing)
  const onsets:number[]=[]
  const frames=new SpeechFrames(()=>{},{
    start(_id,_offset,onset){onsets.push(clock[onset*8])},stop(){}
  })
  frames.push(clean)
  frames.finish()
  // Observed starts from the original capture. The weak intervening burst
  // used to emit a third start and cancel the first pending reply.
  assert.deepEqual(onsets,[11312,17712])
})

test('Реальный звонок с обрывом вступления · слабый звук остаётся в STT без перебивания',t=>{
  const track=localCapture(72146)
  if(!track)return t.skip('Нет локальной записи')
  const {audio,playing,clock}=track
  const input=new PhoneInput()
  const detected:number[]=[],confirmed=new Map<number,number>()
  let start=0,now=0,samples=0
  const frames=new SpeechFrames(m=>{if('audio' in m)samples+=Buffer.byteLength(m.audio,'base64')/2},{
    start(_id,_off,onset){start=onset;detected.push(clock[onset*8])},
    confirmed(){
      const ms=clock[start*8]
      assert.ok(!confirmed.has(ms))
      confirmed.set(ms,now-start)
    },stop(){}
  })
  for(let i=0;i<audio.length;i+=160){
    const chunk=audio.subarray(i,i+160)
    now=(i+chunk.length)/8
    frames.push(input.push(chunk,!!playing[i/160]))
  }
  frames.push(input.finish())
  frames.finish()
  assert.equal(samples,audio.length)
  // Observed burst that cut the opening, then the two turns with actual
  // ASR words in the archived call. This measures detection, not a PBX ACK.
  assert.ok(detected.includes(836))
  assert.ok(!confirmed.has(836))
  for(const ms of [3023,66626])assert.ok((confirmed.get(ms)??Infinity)<500)
  t.diagnostic('Всего участков '+detected.length+', с устойчивой речью '+confirmed.size+
    ', подтверждение двух распознанных реплик через '+[confirmed.get(3023),confirmed.get(66626)].join(' и ')+' мс')
})

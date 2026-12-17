import test from 'node:test'
import assert from 'node:assert/strict'
import {existsSync, readFileSync} from 'node:fs'
import {join} from 'node:path'
import {setImmediate as tick} from 'node:timers/promises'
import {localOutput} from './omni-output.ts'
import {readPhraseBank,trimLead} from './omni.ts'
import {localSpeech,localTempo} from './tempo.ts'
import {selectProfile} from './profiles.ts'
import {continuation} from './intro.ts'
import {fixedPhrases,localVoiceStyle} from './local-profile.ts'

const sample=join(import.meta.dirname,'../.runtime/omnivoice/response.alaw')
test('Локальный голос · один проход 1,05× сохраняет края каждой реальной озвучки и оставляет оригинал',t=>{
 const bank=readPhraseBank('mlx')
 if(!bank.size)return t.skip('Нет локальных озвучек')
 assert.equal(localTempo,1.05)
 for(const raw of bank.values()){
   const base=trimLead(raw),copy=Buffer.from(base),out=localSpeech(base)
   assert.equal(out.length,Math.round(base.length/localTempo))
   assert.deepEqual(out.subarray(0,320),base.subarray(0,320))
   assert.deepEqual(out.subarray(-320),base.subarray(-320))
   assert.deepEqual(base,copy)
 }
})
test('Локальный голос · локальная озвучка в мужском роде и только текст от API',()=>{
 const profile=selectProfile('omni','')
 assert.deepEqual(profile.session.output_modalities,['text'])
 assert.equal(profile.session.audio.output,undefined)
 assert.match(profile.session.instructions,/Тебя зовут Глас/)
 assert.match(fixedPhrases[0],/Меня зовут Глас\. Я робот/)
 assert.doesNotMatch(fixedPhrases[0],/Локальный голос/)
 assert.match(continuation('omni'),/остановился/)
 assert.equal(new Set(fixedPhrases).size,fixedPhrases.length)
})
test('Локальный голос · голос не подмешивает агросценарий в диалог из конструктора',()=>{
 assert.match(localVoiceStyle(false),/сценарию кампании/u)
 assert.doesNotMatch(localVoiceStyle(false),/(?<!\p{L})(?:зерн|тонн|пшениц|протеин|цен[ау]|НДС|закуп)/iu)
 assert.ok(fixedPhrases.every(x=>!/[0-9]/u.test(x)))
})
test('Локальный голос · при обрезке начала сохраняем тихие согласные, хвост и внутренние паузы',t=>{
 if(!existsSync(sample))return t.skip('Нет локальной пробы OmniVoice')
 const raw=readFileSync(sample)
 const cut=trimLead(raw)
 assert.ok(raw.length>=cut.length && raw.length-cut.length<=8000)
 assert.deepEqual(raw.subarray(raw.length-cut.length),cut)
 assert.deepEqual(trimLead(cut),cut)
})
for(const cancel of [true,false]){
 test('Локальный голос · синтез для кампании, '+(cancel?'перебивание':'порядок фраз'),async t=>{
  if(!existsSync(sample))return t.skip('Нет локальной пробы OmniVoice')
  const raw=readFileSync(sample)
  const audio:Buffer[]=[],texts:string[]=[]
  let done=0,stops=0
  const stream=localOutput({
   async render(phrase){texts.push(phrase); await tick();return raw},
   cancelPending(){stops++}
  })({audio:b=>audio.push(b),done:()=>done++,error:code=>assert.fail(code)})
  stream.write('Удобно сейчас говорить?')
  await Promise.resolve()
  assert.deepEqual(texts,['Удобно сейчас говорить?'])
  stream.write(' Когда вам лучше перезвонить?')
  stream.finish()
  if(cancel)stream.cancel()
  await tick();await tick();await tick()
  assert.equal(audio.length,cancel?0:2)
  assert.equal(done,cancel?0:1)
  assert.equal(stops,cancel?1:0)
  assert.equal(texts.length,cancel?1:2)
  if(!cancel)assert.equal(texts[1],'Когда вам лучше перезвонить?')
 })
}

import test from 'node:test'
import assert from 'node:assert/strict'
import {existsSync, readFileSync} from 'node:fs'
import {join} from 'node:path'
import {setImmediate as tick} from 'node:timers/promises'
import {localOutput} from './omni-output.ts'
import {readPhraseBank,trimLead} from './omni.ts'
import {localSpeech,localTempo} from './tempo.ts'
import {Transcript} from './transcript.ts'
import {Stereo} from './stereo.ts'
import {campaignProfile,selectProfile} from './profiles.ts'
import {continuation} from './intro.ts'
import {fixedPhrases,localVoiceStyle} from './local-profile.ts'

const sample=join(import.meta.dirname,'../.runtime/omnivoice/response.alaw')
test('Локальный голос · темп звонка по умолчанию 1×',()=>{
 assert.equal(localTempo,1)
})
test('Кампания Гласа · Realtime слушает аудио и управляет перебиванием, озвучка локальная',()=>{
 const profile=campaignProfile('omni','')
 assert.equal(profile.provider,'openai')
 assert.match(profile.model,/^gpt-realtime/u)
 assert.deepEqual(profile.session.output_modalities,['text'])
 assert.equal('output' in profile.session.audio,false)
 const vad=profile.session.audio.input.turn_detection
 assert.ok('interrupt_response' in vad&&vad.interrupt_response&&vad.create_response)
 assert.equal(profile.session.audio.input.format.type,'audio/pcma')
})
test('Локальный голос · при 1× каждый отсчёт сохраняется, при 1,05× сохраняются края',t=>{
 const bank=readPhraseBank('mlx')
 if(!bank.size)return t.skip('Нет локальных озвучек')
 for(const raw of bank.values()){
   const base=trimLead(raw),copy=Buffer.from(base),normal=localSpeech(base)
   assert.deepEqual(normal,copy)
   assert.notEqual(normal,base)
   const out=localSpeech(base,1.05)
   assert.equal(out.length,Math.round(base.length/1.05))
   assert.deepEqual(out.subarray(0,320),base.subarray(0,320))
   assert.deepEqual(out.subarray(-320),base.subarray(-320))
   assert.deepEqual(base,copy)
 }
})
test('Распознавание · опоздавший текст не подменяет последнее высказывание',()=>{
 const captions=new Transcript(new Stereo(),()=>{})
 captions.start('first',0)
 captions.start('latest',0)
 // Two quotations from the organizer's script, without writing a call.
 captions.user('first','Ну, по пятнадцать.',false)
 assert.equal(captions.userText('latest'),'')
 captions.commit('committed','latest')
 captions.user('committed','Без НДС.',false)
 assert.equal(captions.userText('latest'),'Без НДС.')
})
test('Локальный голос · локальная озвучка в мужском роде и только текст от API',()=>{
 const profile=selectProfile('omni','')
 assert.deepEqual(profile.session.output_modalities,['text'])
 assert.equal('output' in profile.session.audio,false)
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
  stream.write('А откуда именно забирать?')
  await Promise.resolve()
  assert.deepEqual(texts,['А откуда именно забирать?'])
  stream.write(' Сколько тонн готовы продать?')
  stream.finish()
  if(cancel)stream.cancel()
  await tick();await tick();await tick()
  assert.equal(audio.length,cancel?0:2)
  assert.equal(done,cancel?0:1)
  assert.equal(stops,cancel?1:0)
  assert.equal(texts.length,cancel?1:2)
  if(!cancel)assert.equal(texts[1],'Сколько тонн готовы продать?')
 })
}

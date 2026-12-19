import test from 'node:test'
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {existsSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs'
import {dirname,join} from 'node:path'
import {cachePath,readPhraseBank,trimLead} from './omni.ts'
import {fixedPhrases,fixedPhrasesFor,guardPhrases,initialPhrases,localVoices,localVoiceStyle,clarificationQuestions} from './local-profile.ts'
import {hasSound} from './pcma.ts'

// Use only the approved script and locally prepared clips. These tests
// don't start a model, request credentials or write to the real bank.
test('OmniVoice · подготавливаются только дословные служебные ответы, список не попадает в инструкции',t=>{
  const file=join(import.meta.dirname,'../../platform/server/commercial.ts')
  if(!existsSync(file))return t.skip('Нет исходников платформы')
  const replies=readFileSync(file,'utf8').split('\n').filter(line=>line.includes('return '))
  const checks=['giga-turn','price-clarity','turn-policy'].map(f=>readFileSync(join(dirname(file),f+'.ts'),'utf8'))
  assert.ok(Object.isFrozen(fixedPhrases))
  assert.deepEqual(fixedPhrases,[...initialPhrases,...guardPhrases])
  for(const voice of localVoices){
    for(const text of fixedPhrasesFor(voice).slice(initialPhrases.length)){
      const source=clarificationQuestions.includes(text)?checks:replies
      assert.ok(source.some(line=>line.includes("'"+text+"'")))
      assert.doesNotMatch(text,/[\d₽%]/u)
      assert.ok(!localVoiceStyle(false,false,voice).includes(text))
    }
  }
})

for(const voice of localVoices)test(voice+' · служебные реплики звучат без длинной начальной тишины',t=>{
  const bank=readPhraseBank('mlx',undefined,voice)
  const replies=fixedPhrasesFor(voice).slice(initialPhrases.length)
  if(!replies.some(text=>bank.has(text)))return t.skip('Нет новых локальных озвучек')
  for(const text of replies){
    const raw=bank.get(text)
    assert.ok(raw)
    const audio=trimLead(raw)
    const removed=raw.length-audio.length
    assert.ok(removed>=0&&removed<=8000)
    assert.deepEqual(audio,raw.subarray(removed))
    for(let i=0;i<removed;i+=80)assert.ok(!hasSound(raw.subarray(i,i+80)))
    let onset=0
    while(onset<audio.length&&!hasSound(audio.subarray(onset,onset+80)))onset+=80
    assert.ok(onset<audio.length&&onset<1600)
  }
})

test('Глас · чужой движок не использует банк, повреждённый фрагмент не отменяет остальные',t=>{
  const bank=readPhraseBank('mlx')
  if(bank.size<2)return t.skip('Нет локальных озвучек')
  const dir=mkdtempSync(join(dirname(cachePath),'verify-bank-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const path=join(dir,'clips.json')
  const doc=JSON.parse(readFileSync(cachePath,'utf8'))
  const [first,second]=[...bank.keys()]
  const key=(text:string)=>createHash('sha256').update(text).digest('hex')
  doc.clips[key(first)].sha256=doc.clips[key(second)].sha256
  writeFileSync(path,JSON.stringify(doc),{flag:'wx',mode:0o600})
  const checked=readPhraseBank('mlx',path)
  assert.equal(checked.size,bank.size-1)
  assert.ok(!checked.has(first))
  for(const [text,clip] of checked)assert.deepEqual(clip,bank.get(text))
  assert.equal(readPhraseBank('torch',path).size,0)
})

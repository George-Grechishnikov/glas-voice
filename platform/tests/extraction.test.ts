import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import test from 'node:test'
import { isDoNotCall } from '../server/analysis.ts'
import { compareReadings, numericText, quoteSource, tradeNumbers } from '../server/analysis-language.ts'
import { checkedResult } from '../server/transcript.ts'
import { previousContext } from '../server/dialogue.ts'
import { indicators,isPrice,rowsFor } from '../src/position-data.ts'
import type { State } from '../shared.ts'

// Original meeting subtitles are local inputs only. They are not phone calls,
// so the test assigns no speaker, supplier, stage or offer to any quotation.
const dir=resolve(import.meta.dirname,'../.runtime/fixtures')
const paths=[5,48,49].map(n=>resolve(dir,'source-'+n+'.srt'))

test('Источники · точные цитаты, фрагменты чисел и привязка к таймкодам трёх записей',t=>{
  if(!paths.every(path=>existsSync(path)))return t.skip('Локальные субтитры встречи недоступны')
  let total=0,ambiguous=0,fragments=0
  for(const path of paths){
    const cues=readFileSync(path,'utf8').trim().split(/\r?\n\s*\r?\n/u).map(block=>{
      const [,stamp,...body]=block.split(/\r?\n/u)
      const time=/^(\d+):(\d+):(\d+),(\d+) -->/u.exec(stamp)
      assert.ok(time)
      const [,h,m,s,f]=time.map(Number)
      return {ms:((h*60+m)*60+s)*1000+f,text:body.join(' ').trim()}
    })
    assert.ok(cues.length>1)
    for (const [i,cue] of cues.entries()){
      const {ms,text:quote}=cue
      assert.equal(quoteSource(cues,{quote,ms})?.line,cue)
      if (quote.includes('робот не справляется, не звонит')) assert.equal(isDoNotCall(quote),false)
      total++
      const other=cues[(i+1)%cues.length]
      if(!other.text.includes(quote))assert.equal(quoteSource(cues,{quote,ms:other.ms}),undefined)
      if(cues.some(line=>line!==cue && line.text===quote)){
        assert.equal(quoteSource(cues,{quote}),undefined)
        ambiguous++
      }
      for (const [digits] of quote.matchAll(/\d{2,}/gu)) {
        const fragment=digits.slice(1)
        if(new RegExp('(?<![\\p{L}\\p{N}])'+fragment+'(?![\\p{L}\\p{N}])','u').test(quote))continue
        assert.equal(quoteSource(cues,{quote:fragment,ms}),undefined)
        fragments++
      }
    }
  }
  assert.ok(ambiguous>0 && fragments>0)
  t.diagnostic('Точных фрагментов — '+total+', повторов без однозначного времени — '+ambiguous+', обрезанных чисел — '+fragments+'.')
})

// Explicit opt-in. Read the selected call from the local application without
// copying its transcript to source, assigning offers or contacting providers.
if(process.env.GLAS_TEST_CALL_STARTED)test('Локальный разговор · единицы, исправления и неподтверждённые цифры',async t=>{
  const res=await fetch('http://127.0.0.1:4343/api/state',{redirect:'error',signal:AbortSignal.timeout(6000)})
  assert.ok(res.ok)
  const state:State=await res.json()
  const call=state.calls.find(c=>c.started===process.env.GLAS_TEST_CALL_STARTED&&c.source==='platform'&&c.ended)
  assert.ok(call?.recording)
  const lines=call.transcript.filter(l=>l.speaker==='user')
  const before=JSON.stringify(call)
  const differences=compareReadings(call)
  for(const {live,local} of differences){
    assert.ok(lines.some(l=>l.text.includes(live)&&l.ms>=local.ms-7500&&l.ms<=local.endMs+500))
    assert.ok(call.transcriptState?.secondPass?.includes(local))
    assert.ok(local.ms<local.endMs&&local.ms<call.durationMs)
  }
  for(const m of call.analysis?.mentions??[])assert.ok(quoteSource(lines,m))
  const cfg=state.campaigns.find(c=>c.id===call.campaignId)?.config
  assert.ok(cfg)
  const context=previousContext(cfg,call)
  if(call.result?.action==='manager_review'){
    for(const m of call.analysis?.mentions??[])assert.ok(!context.includes(m.quote))
  }
  const shown=rowsFor(call.result).flatMap(item=>indicators(call.result,call,item,call.schema?.fields??cfg.fields))
  for(const entry of shown.filter(row=>row.kind==='check')){
    assert.ok(entry.clips.some(clip=>clip.ms===entry.ms))
    for(const clip of entry.clips)assert.ok(
      call.transcript.some(l=>l.ms===clip.ms&&l.speaker===(clip.speaker??'user')&&l.text.includes(clip.text))||
      call.transcriptState?.secondPass?.some(l=>l.ms===clip.ms&&l.text===clip.text))
    if(!entry.field)assert.ok(entry.clips.some(clip=>clip.label.includes('черновик')))
  }
  if(call.result?.items.length===1){
    for(const id of ['price','volume','vat']){
      const last=call.analysis?.mentions.filter(m=>m.field===id&&m.itemId!==null).at(-1)
      if(!last||last.status!=='stated'||call.result.items[0].fields[id]?.value!=null)continue
      const row=shown.find(v=>v.id===id)
      assert.equal(row?.kind,'check')
      assert.ok(row.clips.some(c=>c.text===last.quote))
      const numbers=tradeNumbers(last.quote)
      if(isPrice(id))assert.ok(!/[\d₽]/u.test(row.text))
      else if(numbers.length===1&&row.text!=='Несколько вариантов'&&row.text!=='Разные значения'){
        assert.ok(numericText(row.text).split(' ').includes(String(numbers[0].value)))
        if(numbers[0].unit==='incompatible')assert.ok(!row.text.includes('₽'))
      }
    }
  }
  t.diagnostic('В таблице показателей — '+shown.length+', со статусом проверки — '+shown.filter(v=>v.kind==='check').length+'.')
  if(differences.length&&call.result?.refusal==='active'){
    assert.equal(checkedResult(call,call.result).action,'manager_review')
  }
  assert.equal(JSON.stringify(call),before)
  t.diagnostic('Расхождений — '+differences.length+', цитат с источником — '+(call.analysis?.mentions.length??0)+'.')
  let total=0,superseded=0,conflicts=0,rates=0
  for(const line of lines){
    const text=numericText(line.text)
    const mentions=tradeNumbers(line.text)
    for(const [index,n] of mentions.entries()){
      assert.ok(text.split(' ').includes(String(n.value)))
      assert.ok(quoteSource(lines,{quote:line.text,ms:line.ms}))
      if(n.superseded){
        assert.ok(mentions.slice(index+1).some(later=>later.role===n.role&&!later.superseded))
        superseded++
      }
      if(n.unit==='incompatible')conflicts++
      if(n.unit==='%'){
        assert.equal(n.role,'percent')
        rates++
      }
      if(n.unit==='RUB/t')assert.match(text,/руб|₽| р /u)
      if(n.unit==='t')assert.match(text,/тонн| т(?: |$)/u)
      total++
    }
    if(/\d+ %/u.test(text))assert.ok(mentions.some(n=>n.role==='percent'))
    if(/\d+ (?:рублей|₽) за тонну .*а нет .*\d+ за тонну/u.test(text))
      assert.ok(mentions.some(n=>n.role==='price'&&n.superseded))
    if(/\d+ (?:лей|евро|долларов|тенге) за тонну/u.test(text))
      assert.ok(mentions.some(n=>n.role==='price'&&n.unit==='incompatible'))
  }
  for(const item of call.result?.items??[]){
    for(const key of ['price','volume','vat']){
      const fact=item.fields[key]
      if(fact?.value==null)continue
      assert.ok(quoteSource(lines,fact))
      if(key==='price'&&fact.confirmedMs==null){
        assert.ok(fact.readbackMs==null)
        assert.ok(tradeNumbers(fact.quote!).some(n=>!n.superseded&&!n.shorthand&&n.value===fact.value))
        continue
      }
      const at=call.transcript.findIndex(l=>l.ms===fact.confirmedMs&&l.speaker==='user')
      assert.ok(at>0&&call.transcript[at-1].speaker==='assistant')
    }
  }
  t.diagnostic('Числовых упоминаний — '+total+', заменено в пределах реплики — '+superseded+
    ', несовместимых единиц — '+conflicts+', процентов — '+rates+'.')
})

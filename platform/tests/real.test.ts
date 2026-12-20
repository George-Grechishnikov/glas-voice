import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { createRequire } from 'node:module'
import type { ContactRow } from '../shared.ts'
import { agro, campaign, readContacts, validate } from '../server/domain.ts'
import { history, LAB } from '../server/history.ts'
import { activity, answeredCalls, cardsFor } from '../src/activity.ts'
import { searchKB, validateKB } from '../server/tools-kb.ts'

// No application bootstrap. These imports do not open a DB, AMI or API session.
const reportFile = join(LAB, 'Проверка-Realtime.md')
const logFile = join(LAB, '.runtime', 'voice.log')
const published = campaign(agro())

function milliseconds(value: unknown): number[] {
  assert.ok(Array.isArray(value) && value.every(n => Number.isSafeInteger(n) && n >= 0))
  return value
}
function median(values: number[]) {
  const sorted = [...values].sort((a,b) => a-b)
  assert.ok(sorted.length)
  return (sorted[Math.floor(sorted.length/2)] + sorted[Math.floor((sorted.length-1)/2)])/2
}

test('Опубликованная конфигурация агрозакупок проходит валидацию и сохраняет связи правил', t => {
  const config = validate(published.config, true)
  assert.ok(published.version > 0)
  assert.ok(config.fields.length && config.stages.length && config.rules.length)
  assert.ok(config.fields.some(f=>f.scope==='item') && config.fields.some(f=>f.scope==='contact'))
  for (const rule of config.rules) {
    assert.ok(config.fields.some(f=>f.id===rule.field))
    assert.ok(!rule.stageId || config.stages.some(s=>s.id===rule.stageId))
  }
  assert.ok(JSON.stringify(validate(config,true))===JSON.stringify(config))
  t.diagnostic('Полей '+config.fields.length+', этапов '+config.stages.length+', правил '+config.rules.length)
})

test('Длительность и медианы первого сеанса сверяются с опубликованными измерениями', t => {
  if (!existsSync(reportFile)) return t.skip('Локальный отчёт не найден')
  const md = readFileSync(reportFile,'utf8')
  const calls = history(published.id).filter(c=>c.metrics.source===basename(reportFile))
  assert.ok(calls.length>0, 'Не удалось прочитать отчёт Realtime')
  const first = calls[0]
  const duration = /длился\s+\*\*([\d,]+)\s+секунд/u.exec(md)
  assert.ok(duration)
  assert.equal(first.durationMs,Math.round(Number(duration[1].replace(',','.'))*1000))
  assert.ok(first.ended)
  // The wall clock and monotonic timer are distinct measurements.
  const clock = new Intl.DateTimeFormat('ru-RU',{
    timeZone:'Europe/Moscow',hour:'2-digit',minute:'2-digit',second:'2-digit',fractionalSecondDigits:3
  })
  for (const [label, stamp] of [['открылся аудиоканал',first.started],['Соединение закрыто',first.ended]]) {
    const row=md.split('\n').find(l=>l.includes(label))
    assert.ok(row?.includes(clock.format(new Date(stamp))))
  }
  const latencies=milliseconds(first.metrics.latenciesMs)
  const flushes=milliseconds(first.metrics.flushMs)
  const lines=md.split('\n').filter(l=>l.includes('Медиана **'))
  function measured(fragment:string) {
    const found=lines.find(l=>l.includes(fragment))?.match(/Медиана \*\*([\d,]+) мс/u)
    assert.ok(found)
    return Number(found[1].replace(',','.'))
  }
  assert.equal(median(latencies),measured('окончания речи'))
  assert.equal(median(flushes),measured('очистки очереди'))
  assert.equal(first.metrics.interruptions,flushes.length)
  assert.ok(!first.recording && !first.transcript.length && !first.result)
  t.diagnostic('Сеанс '+first.durationMs+' мс, ответов в выборке '+latencies.length+
    ', медиана до звука в Node '+median(latencies)+' мс, медиана очистки '+median(flushes)+' мс')
})

type LogEntry = { event:string,time:string,ms:number,at:number,played_ms:number,queue_ms:number }

test('История сверяется с временными отметками завершённых сеансов локального журнала', t => {
  const dir = join(LAB, '.runtime')
  if (!existsSync(dir)) return t.skip('Локального журнала нет')
  // Rotation moves completed realtime sessions out of voice.log.
  // Use the same frozen bytes on both sides of the comparison.
  const files = readdirSync(dir).filter(name => /^voice-realtime-\d{8}-\d{6}\.log$/u.test(name)).sort()
  if (existsSync(logFile)) files.push(basename(logFile))
  const text = files.map(name => readFileSync(join(dir, name), 'utf8')).join('\n')
  const logs:LogEntry[]=[]
  for(const line of text.split('\n')) {
    if(!line.startsWith('{')) continue
    try {
      const row = JSON.parse(line)
      if(typeof row?.event==='string') logs.push(row)
    } catch { /* the running logger may be appending its last line */ }
  }
  const ends = logs.filter(e=>e.event==='realtime_end')
  if(!ends.length) return t.skip('В доступных журналах нет завершённых сеансов')
  const imported = history(published.id, text)
  assert.equal(new Set(imported.map(c=>c.started)).size, imported.length)
  assert.equal(new Set(imported.map(c=>c.id)).size, imported.length)
  let checked=0,total=0,start=-1
  const byTime=new Map(imported.map(call=>[call.started,call]))
  const seen = new Set<string>()
  for (const [index,end] of logs.entries()) {
    if(end.event==='realtime_start') start=index
    if(end.event!=='realtime_end'||start<0) continue
    const call=byTime.get(logs[start].time)
    const events=logs.slice(start+1,index)
    start=-1
    if(!call || call.metrics.source!==basename(logFile) || seen.has(call.started)) continue
    seen.add(call.started)
    // Reconstruct from event timestamps instead of trusting since_stop_ms.
    // A greeting has no preceding human speech and must not enter this metric.
    const latency:number[]=[]
    let stopped:number|undefined
    for(const entry of events) {
      if(entry.event==='speech_stop') stopped=entry.at
      if(entry.event==='audio_out' && stopped!==undefined) {
        latency.push(entry.at-stopped)
        stopped=undefined
      }
    }
    const cut=events.filter(e=>e.event==='barge_in' && e.played_ms>0)
    assert.deepEqual(milliseconds(call.metrics.latenciesMs),latency)
    assert.deepEqual(milliseconds(call.metrics.flushMs),cut.map(e=>e.queue_ms))
    assert.equal(call.metrics.interruptions,cut.length)
    assert.equal(call.durationMs,end.ms)
    assert.ok(call.ended===end.time && call.status==='answered' && call.campaignId===published.id)
    assert.ok(!call.recording && !call.transcript.length && !call.result)
    checked++
    total+=end.ms
    t.diagnostic('Сеанс '+checked+', длительность '+end.ms+' мс, измерений ответа '+latency.length+
      (latency.length?', медиана в Node '+median(latency)+' мс':'')+', очисток после начала звука '+cut.length)
  }
  assert.ok(checked>0,'Ни один завершённый сеанс журнала не попал в историю')
  assert.equal(checked,imported.filter(c=>c.metrics.source===basename(logFile)).length)
  t.diagnostic('Проверено '+checked+' из '+ends.length+' завершений, суммарно '+total+' мс')
})

test('Поиск по реальному Markdown возвращает исходный фрагмент и проверяемую строку', t => {
  if (!existsSync(reportFile)) return t.skip('Исходный Markdown недоступен')
  const content = readFileSync(reportFile,'utf8')
  const lines = content.split(/\r?\n/)
  const title = lines.find(line=>line.startsWith('# '))?.slice(2).trim()
  assert.ok(title)
  const doc = {id:published.id, name:basename(reportFile), format:'md' as const,content}
  const config = validate({...published.config,knowledge:[doc]},true)
  validateKB(config)
  const hits = searchKB(config,title.toLocaleUpperCase('ru'))
  assert.ok(hits.length>0 && hits[0].text.includes(title))
  for (const hit of hits) {
    assert.ok(hit.source.startsWith(doc.name))
    const origin = /строка (\d+)/u.exec(hit.source)
    assert.ok(origin)
    assert.ok(lines.slice(Number(origin[1])-1).join('\n').startsWith(hit.text))
  }
  t.diagnostic('Сверено фрагментов с указанием строки '+hits.length)
})

// Optional real workbook check. Set CONTACTS_XLSX and make Playwright
// available to Node. No HTTP, no DB, no workbook fixture or exported data.
async function workbookRows(path:string):Promise<ContactRow[]>{
  const {build}=await import('vite')
  const {chromium}=createRequire(import.meta.url)('playwright')
  const result=await build({configFile:false,logLevel:'error',build:{write:false,lib:{
    entry:resolve(import.meta.dirname,'../src/contact-sheet.ts'),name:'sheet',formats:['iife']
  }}})
  assert.ok(Array.isArray(result)&&result[0].output[0].type==='chunk')
  const browser=await chromium.launch({channel:'chrome',headless:true,args:['--disable-background-networking','--disable-sync','--disable-component-update']})
  try{
    const page=await browser.newPage({offline:true})
    await page.route('**/*',(route:{abort:()=>Promise<void>})=>route.abort())
    await page.addScriptTag({content:result[0].output[0].code})
    return await page.evaluate((bytes:number[])=>{
      const {sheet}=globalThis as typeof globalThis & {sheet:typeof import('../src/contact-sheet.ts')}
      return sheet.contactSheet(Uint8Array.from(bytes))
    },[...readFileSync(path)])
  }finally{await browser.close()}
}

test('Повторный импорт предоставленных контактов не создаёт дубликатов и не назначает звонки', async t => {
  // Inspect only deliberately supplied contact lists, never logs or runtime data.
  const roots=[resolve(import.meta.dirname,'../..'),resolve(import.meta.dirname,'..')]
  const sources=roots.flatMap(root=>readdirSync(root,{withFileTypes:true})
    .filter(f=>f.isFile() && /^(contacts?|контакты|база[ _-]?(номеров|контактов))\.csv$/iu.test(f.name))
    .map(f=>join(root,f.name)))
  if(process.env.CONTACTS_XLSX)sources.push(process.env.CONTACTS_XLSX)
  if(!sources.length)return t.skip('Нет контактного CSV или файла CONTACTS_XLSX для проверки')
  for(const source of sources) {
    const data=/\.xlsx$/i.test(source)?await workbookRows(source):readFileSync(source,'utf8')
    const first=readContacts(data,published.id,[])
    const normalized=first.contacts.flatMap(c=>[c.phone,...(c.alternatePhones??[])])
    assert.ok(normalized.length>0)
    assert.equal(first.numbers,normalized.length)
    assert.equal(new Set(normalized).size,normalized.length)
    assert.ok(first.contacts.every(c=>c.paused&&!c.scheduled&&!c.authorizedVersion&&!c.attempts))
    if(Array.isArray(data)){
      assert.ok(data.every(row=>Object.keys(row).sort().join(',')==='line,name,phones'))
      assert.ok(first.conflicts.every(lines=>lines.length>1&&lines.every(line=>data.some(r=>r.line===line))))
      const reverse=readContacts([...data].reverse(),published.id,[])
      const other=new Set(reverse.contacts.flatMap(c=>[c.phone,...(c.alternatePhones??[])]))
      assert.equal(other.size,normalized.length)
      assert.ok(normalized.every(n=>other.has(n)))
      assert.equal(reverse.conflicts.length,first.conflicts.length)
      t.diagnostic('Строк '+data.length+', заполненных телефонов '+data.reduce((sum,row)=>sum+row.phones.length,0)+', общих номеров на проверку '+first.conflicts.length)
    }
    const again=readContacts(data,published.id,normalized)
    assert.equal(again.contacts.length,0)
    assert.equal(again.duplicates,first.duplicates+normalized.length)
    assert.deepEqual(again.invalid,first.invalid)
    assert.deepEqual(again.conflicts,first.conflicts)
    t.diagnostic('Карточек '+first.contacts.length+', номеров в них '+normalized.length+', дубликатов '+first.duplicates+', строк с ошибками '+first.invalid.length)
  }
})

test('Проверки связи остаются в журнале и не увеличивают показатели кампании', t => {
  const calls = history(published.id)
  if (!calls.length) return t.skip('Нет локальных сеансов SIP')
  assert.ok(calls.every(c => c.source==='sip-lab' && c.contactId===null))
  const summary=activity(published,[],calls,null)
  assert.equal(summary.running,false)
  assert.equal(summary.tried,0)
  assert.equal(summary.spoken,0)
  assert.equal(summary.items,0)
  assert.equal(summary.review,0)
  assert.deepEqual(answeredCalls(calls),[])
  assert.deepEqual(cardsFor([],calls),[])
  t.diagnostic('Сверено сеансов SIP — '+calls.length)
})

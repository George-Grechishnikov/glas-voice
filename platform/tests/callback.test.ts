import {test} from 'node:test'
import assert from 'node:assert/strict'
import type {State} from '../shared.ts'
import {callbackRequest,callbackTurn} from '../server/callback.ts'
import {quoteSource} from '../server/analysis-language.ts'
import {inWindow} from '../server/domain.ts'

// Use only existing recordings, never a constructed caller response. A
// prefix replay lets us test corrections without changing a single word.
if(process.env.GLAS_TEST_LOCAL_OFFERS==='1')test('Перезвон · последняя просьба, первоисточники и рабочее окно на реальных звонках',async t=>{
  const res=await fetch('http://127.0.0.1:4343/api/state',{redirect:'error',signal:AbortSignal.timeout(6000)})
  assert.ok(res.ok)
  const state:State=await res.json()
  let total=0,requests=0,corrections=0,unrelated=0
  for(const c of state.calls){
    if(!c.ended||c.status!=='answered'||!c.transcript.length)continue
    const base=state.campaigns.find(entry=>entry.id===c.campaignId)?.config
    if(!base)continue
    const config=c.schema?{...base,phone:{...base.phone,timezone:c.schema.timezone}}:base
    const original=JSON.stringify(c)
    const result=callbackRequest(config,c)
    assert.ok(original===JSON.stringify(c))
    total++
    const speakers=c.transcript.filter(l=>l.source!=='local'&&l.speaker==='user')
    if(!speakers.some(l=>/звон|набер|набир|свяж|созвон/iu.test(l.text))&&
       !c.transcript.some(l=>l.speaker==='assistant'&&/перезвон|принять наш звонок|лучше набрать/iu.test(l.text))&&
       speakers.some(l=>/завтра|вечера|\d+:\d+/iu.test(l.text))){
      assert.ok(result.kind!=='timed')
      unrelated++
    }
    if(result.kind!=='timed')continue
    requests++
    const {at,proof,withinWindow}=result
    const source=quoteSource(speakers,proof)
    assert.ok(source)
    assert.equal(proof.value,at)
    assert.ok(Date.parse(at)>Date.parse(c.started)+source.line.ms)
    assert.equal(inWindow(config,new Date(at)),withinWindow)
    for(const cited of proof.related??[]){
      assert.ok(cited.ms<source.line.ms&&quoteSource(speakers,cited))
    }
    const times=speakers.filter(l=>/\d{1,2}:\d{2}/u.test(l.text))
    if(times.length<2||!times.every(l=>/^(?:позвоните мне |ну,? )?в \d{1,2}:\d{2}[.!]?$/iu.test(l.text)))continue
    assert.equal(source.line,times.at(-1))
    for(const l of times){
      const transcript=c.transcript.slice(0,c.transcript.indexOf(l)+1)
      const atTurn=callbackRequest(config,{...c,transcript})
      assert.ok(atTurn.kind==='timed')
      const when=Temporal.Instant.from(atTurn.at).toZonedDateTimeISO(config.phone.timezone)
      const [hour,minute]=l.text.match(/\d{1,2}:\d{2}/u)![0].split(':').map(Number)
      assert.equal(when.hour,hour)
      assert.equal(when.minute,minute)
      const heard=Temporal.Instant.fromEpochMilliseconds(Date.parse(c.ended)-c.durationMs+l.ms).toZonedDateTimeISO(config.phone.timezone)
      const rollover=hour*60+minute<=heard.hour*60+heard.minute
      assert.ok(when.toPlainDate().equals(heard.toPlainDate().add({days:rollover?1:0})))
      assert.equal(atTurn.proof.ms,l.ms)
      if(l!==source.line)assert.ok(proof.related?.some(p=>p.ms===l.ms))
    }
    corrections++
  }
  assert.ok(total>0&&requests>0&&corrections>0&&unrelated>0)
  t.diagnostic('Разговоров '+total+', точных просьб '+requests+', переносов '+corrections+', посторонних сроков '+unrelated)
})

if(process.env.GLAS_TEST_LOCAL_OFFERS==='1')test('Перезвон · отдельные слова о времени суток и дате учитываются при разговоре и после отбоя',async()=>{
  const state:State=await (await fetch('http://127.0.0.1:4343/api/state',{redirect:'error'})).json()
  const c=state.calls.find(c=>c.gigaSpeechkit&&c.transcript.some(l=>l.speaker==='user'&&/^вечера[.! ]*$/iu.test(l.text))&&
    c.transcript.some(l=>l.speaker==='user'&&/^сегодня[.! ]*$/iu.test(l.text)))
  assert.ok(c?.ended)
  const cfg=state.campaigns.find(x=>x.id===c.campaignId)?.config
  assert.ok(cfg)
  const request=callbackRequest(cfg,c)
  assert.ok(request.kind==='timed')
  const sources=[...request.proof.related??[],request.proof]
  const part=sources.find(l=>/^вечера[.! ]*$/iu.test(l.quote??''))
  const clock=sources.find(l=>/\d{1,2}:\d{2}/u.test(l.quote??''))
  assert.ok(part&&clock?.quote)
  const [h,m]=clock.quote.match(/\d{1,2}:\d{2}/u)![0].split(':').map(Number)
  const actual=Temporal.Instant.from(request.at).toZonedDateTimeISO(cfg.phone.timezone)
  assert.equal(actual.hour,h%12+12)
  assert.equal(actual.minute,m)
  assert.match(request.proof.quote!,/^сегодня/iu)
  const start=Date.parse(c.ended)-c.durationMs
  assert.ok(actual.toPlainDate().equals(Temporal.Instant.fromEpochMilliseconds(start+request.proof.ms!).toZonedDateTimeISO(cfg.phone.timezone).toPlainDate()))
  let q='',prior=''
  for(const [i,l] of c.transcript.entries()){
    if(l.speaker==='assistant'){if(l.text.includes('?'))q=l.text;continue}
    const step=callbackTurn(cfg,l.text,q,prior,new Date(start+l.ms),c.transcript.slice(0,i+1))
    if(l.ms===part.ms||l.ms===request.proof.ms)assert.equal(step,request.withinWindow?(l.ms===part.ms?'day':'complete'):'outside')
    prior=l.text
  }
})

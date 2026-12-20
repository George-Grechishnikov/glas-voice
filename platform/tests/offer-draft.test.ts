import {checkGapPrice} from './check-gap-price.ts'
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync,existsSync} from 'node:fs'
import type {State,Call} from '../shared.ts'
import {appointment,quoteSource,tradeNumbers,compareReadings} from '../server/analysis-language.ts'
import {cropIds} from '../server/conversation-patterns.ts'
import {localOfferDraft} from '../server/offer-draft.ts'
import {cropStem,verifiedFact,verifyResult} from '../server/analysis.ts'
import {answerPrompt,commonTax,loadingRequest} from '../server/commercial.ts'
import {vat} from '../server/analysis-field.ts'

// Explicit read-only replay. Never copy a phone number, a call ID, a
// transcript or a recognized offer into the fixture or diagnostic output.
if(process.env.GLAS_TEST_LOCAL_OFFERS==='1')test('Локальные записи · целостность цитат, партий и сверок',async t=>{
  const response=await fetch('http://127.0.0.1:4343/api/state',{redirect:'error',signal:AbortSignal.timeout(6000)})
  assert.ok(response.ok)
  const state:State=await response.json()
  let calls=0,lots=0,quotes=0,combined=0,stated=0
  for(const call of state.calls){
    const base=state.campaigns.find(c=>c.id===call.campaignId)?.config
    if(!base||!call.ended)continue
    const config=call.schema?{...base,fields:call.schema.fields,stages:call.schema.stages,
      phone:{...base.phone,timezone:call.schema.timezone}}:base
    const before=JSON.stringify(call)
    const {result,mentions}=localOfferDraft(config,call)
    assert.ok(before===JSON.stringify(call))
    assert.ok(result.action==='manager_review')
    const lines=call.transcript.filter(l=>l.speaker==='user'&&l.source!=='local')
    const ids=new Set(result.items.map(i=>i.itemId))
    assert.equal(ids.size,result.items.length)
    const sharedPlace=lines.find(l=>/^их можно забрать с /iu.test(l.text))
    if(sharedPlace&&result.items.length>1&&config.fields.some(f=>f.id==='pickup_point')){
      assert.ok(mentions.some(m=>m.field==='pickup_point'&&m.itemId===null&&
        m.ms===sharedPlace.ms&&m.status==='unclear'))
      assert.ok(result.items.every(it=>it.fields.pickup_point?.ms!==sharedPlace.ms))
    }
    for(const m of mentions){
      assert.ok(m.source==='stream'&&quoteSource(lines,m))
      assert.ok(m.itemId===null||m.itemId&&ids.has(m.itemId))
    }
    const times=mentions.filter(m=>m.field==='callback_words'&&/\d{1,2}:\d{2}/u.test(m.quote))
    if(times.length>1){
      assert.ok(times.slice(0,-1).every(m=>m.status==='replaced'))
      const last=times.at(-1)!
      assert.ok(last.status==='unclear'&&last.itemId===null)
      if(!appointment(last.quote,call.started,config.phone)?.explicitDay)assert.ok(result.callbackAt===null)
    }
    for(const item of result.items){
      assert.ok(quoteSource(lines,item.fields.culture))
      for(const [id,fact] of Object.entries(item.fields)){
        if(fact.value==null&&fact.draftRubles==null)continue
        if(fact.audio?.method==='gap'){
          checkGapPrice(call,result,id,fact)
          quotes++
          continue
        }
        assert.ok(quoteSource(lines,fact))
        if(['price','delivered_price'].includes(id)&&fact.confirmedMs==null){
          assert.ok(fact.readbackMs==null)
          const line=quoteSource(lines,fact)!.line
          assert.ok(line.source==='reviewed'||line.ms!==call.metrics.transcriptTailMs)
          if(fact.audio?.clarification==='split'){
            const index=call.transcript.indexOf(line)
            const [low,question,repeat]=call.transcript.slice(index+1,index+4)
            assert.deepEqual(fact.related,[low,question,repeat].map(({ms,text})=>({ms,quote:text})))
            assert.deepEqual([low.speaker,question.speaker,repeat.speaker],['user','assistant','user'])
            const a=tradeNumbers(line.text),b=tradeNumbers(low.text)
            assert.ok(a.length===1&&b.length===1&&a[0].value%1000===0&&b[0].value<1000&&b[0].currency==='RUB')
            assert.equal(fact.value,null)
            assert.equal(a[0].value+b[0].value,fact.draftRubles)
            assert.ok(!tradeNumbers(question.text).length&&/рубл.+за тонну/iu.test(question.text))
            const state=call.transcriptState!
            const echo=state.gigaPass?.find(g=>g.ms===repeat.ms&&g.endMs===fact.audio!.endMs)
            assert.ok(echo)
            const agrees=(text:string)=>tradeNumbers(text).length===1&&tradeNumbers(text)[0].value===fact.draftRubles
            assert.ok(agrees(echo.raw)&&agrees(echo.text))
            assert.ok([...state.secondPass??[],...state.focusedPass??[]].some(g=>
              g.ms<echo.endMs&&g.endMs>echo.ms&&agrees(g.text)))
            assert.equal(result.action,'manager_review')
            continue
          }
          const numbers=tradeNumbers(fact.quote!).filter(n=>!n.superseded&&['other','price'].includes(n.role))
          assert.ok(numbers.some(n=>n.value===fact.value&&!n.shorthand&&n.unit!=='incompatible'&&n.basis!=='kg'))
          assert.ok(!compareReadings(call).some(d=>d.field==='price'&&d.ms===line.ms))
          if(fact.audio?.clarification==='currency'){
            const index=call.transcript.indexOf(line)
            const cited=[index-1,index+1,index+2].map(n=>call.transcript[n])
            assert.deepEqual(cited.map(l=>l.speaker),['assistant','assistant','user'])
            assert.ok(cited.every(l=>!l.source))
            assert.deepEqual(fact.related,cited.map(({ms,text})=>({ms,quote:text})))
            assert.match(cited[0].text,/тонну/iu)
            assert.match(cited[1].text,/валют|рублях/iu)
            assert.match(cited[2].text,/рубл|₽/iu)
            assert.ok(!tradeNumbers(cited[2].text).length)
          }else assert.ok(!fact.related||fact.related.every(q=>call.transcript.some(l=>
            l.speaker==='assistant'&&l.ms===q.ms&&l.ms<line.ms&&l.text.includes(q.quote))))
          stated++
        }else if(fact.audio){
          const proof=fact.audio
          const rows=proof.method==='giga'?call.transcriptState?.gigaPass:
            proof.method==='focused'?call.transcriptState?.focusedPass:call.transcriptState?.secondPass
          const reading=rows?.find(r=>r.ms===proof.ms&&r.endMs===proof.endMs&&r.text)
          assert.ok(reading&&fact.confirmedMs==null)
          if(id==='wheat_class'){
            assert.equal(fact.value,fact.quote)
            assert.match(fact.quote!,/^пшеница \S+ класса[.! ]*$/iu)
            const clean=(s:string)=>s.toLowerCase().replace(/[.! ]+$/u,'')
            assert.equal(clean(reading.text),clean(fact.quote!))
            assert.ok(fact.related?.length===1&&/класс/iu.test(fact.related[0].quote))
            continue
          }
          if(id==='vat'){
            const mode=vat(String(fact.value))
            assert.ok(mode!=null)
            if(proof.clarification==='tax_rate'){
              assert.equal(fact.related?.[0]?.ms,item.fields.price.ms)
              const prior=fact.related?.find(q=>q.ms===proof.supersedesMs)
              assert.ok(prior&&prior.ms<fact.ms!&&quoteSource(lines,prior))
              assert.match(prior.quote,/вход|включ/iu)
              const rates=tradeNumbers(String(fact.value)).filter(n=>n.unit==='%')
              assert.equal(rates.length,1)
              for(const text of [fact.quote!,reading.text]){
                assert.ok(tradeNumbers(text).some(n=>n.value===rates[0].value&&n.unit==='%'))
                assert.ok(tradeNumbers(text).some(n=>n.value===item.fields.price.value&&n.currency==='RUB'))
              }
            }else{
              assert.equal(vat(reading.text),mode)
              assert.equal(vat(fact.quote!),mode)
            }
            continue
          }
          const units=id==='volume'?'t':'%'
          assert.ok(tradeNumbers(reading.text).some(n=>n.value===fact.value&&n.unit===units&&!n.superseded))
          assert.ok(tradeNumbers(fact.quote!).some(n=>n.value===fact.value&&!n.superseded))
          if(fact.readbackMs!=null)assert.ok(call.transcript.some(l=>l.ms===fact.readbackMs&&l.speaker==='assistant'))
        }else if(id==='volume'&&fact.readbackMs==null&&fact.confirmedMs==null){
          // A separate seller repetition must contain its own unit and
          // weight. Two chunks of one utterance are not two statements.
          assert.equal(fact.related?.length,1)
          const earlier=fact.related![0]
          assert.ok(earlier.ms<fact.ms!)
          assert.ok(call.transcript.some(l=>l.speaker==='assistant'&&l.ms>earlier.ms&&l.ms<fact.ms!))
          for(const cited of [earlier,fact]){
            const source=quoteSource(lines,cited)?.line
            assert.ok(source?.speaker==='user'&&source.source!=='local'&&source.text.trim()===cited.quote)
            assert.ok(!compareReadings(call).some(d=>d.ms===source.ms))
            const weights=tradeNumbers(source.text).filter(n=>n.role==='volume')
            assert.ok(weights.length===1&&weights[0].unit==='t'&&!weights[0].superseded&&weights[0].value===fact.value)
          }
        }else if(fact.readbackMs!=null&&fact.confirmedMs==null){
          // A statement followed by an accurate recap and a DIFFERENT
          // question is attributed to the seller, never to a later yes.
          const index=call.transcript.findIndex(l=>l.speaker==='user'&&l.ms===fact.ms)
          const next=call.transcript[index+1]
          assert.ok(index>=0&&next?.speaker==='assistant'&&next.ms===fact.readbackMs)
          assert.ok(['volume','protein','gluten','moisture','vat','pickup_point'].includes(id))
          if(typeof fact.value==='number'){
            const unit=id==='volume'?'t':'%'
            const exact=(line:string)=>tradeNumbers(line).some(n=>n.value===fact.value&&n.unit===unit&&!n.superseded)
            assert.ok(exact(fact.quote!))
            if(id==='volume'&&next.text.includes(':')&&cropIds(next.text).length>1){
              // When tonnes qualify an enumerated total, verify both the
              // sum and the amount next to this specific crop.
              const [total,rest]=next.text.split(':')
              const parts=rest.split(/[.!?]/u)[0].split(/\s+и\s+|,\s+/iu)
              const own=cropIds(fact.quote!)
              assert.equal(own.length,1)
              const amounts=parts.map(text=>{
                const ns=tradeNumbers(text)
                assert.equal(ns.length,1)
                assert.equal(cropIds(text).length,1)
                return ns[0].value
              })
              assert.equal(amounts[parts.findIndex(p=>cropIds(p)[0]===own[0])],fact.value)
              assert.equal(tradeNumbers(total).find(n=>n.unit==='t')?.value,amounts.reduce((x,y)=>x+y,0))
              assert.equal(new Set(parts.flatMap(cropIds)).size,parts.length)
            }else assert.ok(exact(next.text))
          }
          if(id==='vat')for(const line of [fact.quote!,next.text])assert.match(line,/ндс/iu)
        }else if(id==='vat'&&fact.confirmedMs===fact.ms){
          const at=call.transcript.findIndex(l=>l.speaker==='user'&&l.ms===fact.ms)
          const prompt=call.transcript[at-1]
          assert.ok(item.fields.price.ms!<fact.readbackMs!&&fact.readbackMs!<fact.ms!)
          assert.ok(prompt?.speaker==='assistant'&&prompt.ms===fact.readbackMs&&/ндс/iu.test(prompt.text))
          assert.match(fact.quote!,/ндс.+(?:включ[её]н|входит)/iu)
        }else if(typeof fact.value==='number'||id==='vat'){
          assert.ok(fact.readbackMs!>fact.ms!&&fact.confirmedMs!>fact.readbackMs!)
          assert.ok(lines.some(l=>l.ms===fact.confirmedMs))
        }
      }
      const crop=cropIds(String(item.fields.culture.value))[0]
      for(const m of mentions.filter(m=>m.field==='price'&&m.itemId===item.itemId)){
        const ids=cropIds(m.quote)
        assert.ok(!ids.length||ids.length===1&&ids[0]===crop)
      }
    }
    // A replay of the actual seller's words, without inventing an affirmative reply.
    // For grouped prices, require a distinct source for each quoted lot.
    for(const line of lines){
      const ids=cropIds(line.text)
      if(ids.length<2||!line.text.includes('рубл')||/достав|предлаг|ставк/iu.test(line.text))continue
      const linked=mentions.filter(m=>m.ms===line.ms&&m.field==='price'&&m.itemId)
      if(linked.length<2)continue
      assert.equal(new Set(linked.map(m=>m.itemId)).size,linked.length)
      assert.equal(new Set(linked.map(m=>m.quote)).size,linked.length)
      const prompt=call.transcript[call.transcript.indexOf(line)-1]
      if(prompt?.speaker==='assistant'&&/за тонну с места/iu.test(prompt.text)&&
         linked.every(m=>m.status==='stated'&&tradeNumbers(m.quote).filter(n=>n.currency==='RUB').length===1)&&
         !mentions.some(m=>m.field==='price'&&m.ms>line.ms)){
        for(const m of linked){
          const price=result.items.find(i=>i.itemId===m.itemId)?.fields.price
          assert.ok(price?.ms===m.ms&&price.quote===m.quote)
          assert.ok(price.value===tradeNumbers(m.quote).find(n=>n.currency==='RUB')!.value)
        }
      }
      combined++
    }
    calls++
    lots+=result.items.length
    quotes+=mentions.length
  }
  assert.ok(calls>0&&lots>0&&quotes>0)
  t.diagnostic('Записей '+calls+', позиций '+lots+', цитат '+quotes+', раздельных цен в общей реплике '+combined+', цен со слов продавца '+stated)
})

// Find the source by dialogue structure, keeping names, amounts, IDs,
// timestamps and transcript text out of the repository. Prefixes use
// actual turns only; never inject a confirmation or a corrected number.
if(process.env.GLAS_TEST_LOCAL_OFFERS==='1')test('Локальная запись · продолжение по выбранной культуре и уточнение единиц',async()=>{
  const res=await fetch('http://127.0.0.1:4343/api/state',{redirect:'error',signal:AbortSignal.timeout(6000)})
  assert.ok(res.ok)
  const state:State=await res.json()
  const call=state.calls.find(c=>c.ended&&c.gigaSpeechkit&&
    c.transcript.some(l=>l.speaker==='user'&&cropIds(l.text).length===3)&&
    c.transcript.some(l=>l.speaker==='user'&&/ндс.+включ[её]н/iu.test(l.text))&&
    c.transcript.some(l=>l.speaker==='user'&&/сами сделайте/iu.test(l.text)))
  assert.ok(call?.schema)
  const base=state.campaigns.find(c=>c.id===call.campaignId)?.config
  assert.ok(base)
  const config={...base,fields:call.schema.fields,stages:call.schema.stages,
    phone:{...base.phone,timezone:call.schema.timezone}}
  const {result,mentions}=localOfferDraft(config,call)
  const lines=call.transcript
  const [chosen,...others]=result.items
  assert.equal(others.length,2)
  const fields=chosen.fields
  const names=result.items.map(i=>cropStem(String(i.fields.culture.value)))
  assert.ok(lines.some(l=>l.speaker==='assistant'&&l.text.toLowerCase().includes(names[0])&&/объем|объём/iu.test(l.text)))
  assert.deepEqual(verifyResult(config,call,result).items,result.items)
  const checked=['price','vat','protein','volume','pickup_point','shipping']
  // A correction must not make the pre-correction turn sequence disappear
  // from regressions. Use the private source if the local operator kept it.
  const snapshot=new URL('../.runtime/crm/'+encodeURIComponent(call.id)+'.before.json',import.meta.url)
  if(existsSync(snapshot)){
    const raw:Call=JSON.parse(readFileSync(snapshot,'utf8')).call
    assert.ok(raw?.id===call.id&&raw.started===call.started)
    const draft=localOfferDraft(config,raw)
    const [main,...rest]=draft.result.items
    assert.equal(main.itemId,chosen.itemId)
    assert.equal(rest.length,others.length)
    for(const key of checked){
      const f=main.fields[key]
      assert.ok(f.value!=null&&f.quote&&f.ms!=null,key)
      if(key!=='pickup_point')assert.equal(f.value,fields[key].value)
      assert.ok(quoteSource(raw.transcript.filter(l=>l.speaker==='user'&&l.source!=='local'),f))
      assert.ok(rest.every(i=>i.fields[key]?.value==null))
    }
    assert.equal(draft.mentions.filter(m=>m.field==='price').length,1)
  }
  for(const key of checked){
    const f=fields[key]
    assert.ok(f.value!=null&&f.quote&&f.ms!=null,key)
    assert.ok(mentions.some(m=>m.field===key&&m.ms===f.ms&&m.itemId===chosen.itemId&&m.status==='stated'))
    assert.ok(quoteSource(lines.filter(l=>l.speaker==='user'&&l.source!=='local'),f))
    for(const name of names.slice(1)){
      const def=config.fields.find(x=>x.id===key)!
      assert.equal(verifiedFact(config,call,def,f,name,names),null)
    }
  }
  for(const other of others){
    assert.deepEqual(Object.keys(other.fields).filter(k=>other.fields[k].value!=null),['culture'])
    // Omit neighbouring lots and reuse their real quotes. The remaining
    // culture must not acquire another crop's facts or shorthand amount.
    const partial=verifyResult(config,call,{...result,items:[{
      ...chosen,fields:{...fields,culture:other.fields.culture}
    }]})
    assert.equal(partial.items.length,1)
    assert.deepEqual(Object.keys(partial.items[0].fields).filter(k=>partial.items[0].fields[k].value!=null),['culture'])
    assert.ok(!partial.items[0].amount)
  }
  const anonymous={...fields}
  delete anonymous.culture
  assert.equal(verifyResult(config,call,{...result,items:[{...chosen,fields:anonymous}]}).items.length,0)
  assert.equal(fields.wheat_class.value,null)
  assert.equal(fields.moisture.value,null)
  assert.equal(fields.shipping.value,loadingRequest)
  assert.equal(fields.pickup_point.value,fields.pickup_point.quote)
  assert.match(fields.pickup_point.quote!,/баз/iu)
  assert.equal(fields.vat.confirmedMs,fields.vat.ms)
  assert.match(String(fields.vat.value),/включ[её]н/iu)
  assert.equal(mentions.filter(m=>m.field==='price').length,1)
  const prefix=(last:number)=>localOfferDraft(config,{...call,transcript:lines.filter(l=>l.ms<=last)}).result.items[0].fields
  const price=fields.price
  assert.equal(price.value,tradeNumbers(price.quote!).find(n=>n.currency==='RUB')?.value)
  assert.equal(prefix(price.ms!).price.value,price.value)
  assert.equal(prefix(fields.vat.ms!).price.value,price.value)
  for(const key of ['volume','protein','shipping']){
    const f=fields[key]
    assert.ok(f.ms!<f.readbackMs!&&f.readbackMs!<f.confirmedMs!)
    assert.equal(prefix(f.readbackMs!)[key].value,null)
    assert.equal(prefix(f.confirmedMs!)[key].value,f.value)
    if(key!=='shipping'){
      const readback=lines.find(l=>l.speaker==='assistant'&&l.ms===f.readbackMs)!
      assert.equal(tradeNumbers(f.quote!)[0].value,f.value)
      assert.ok(tradeNumbers(readback.text).some(n=>n.value===f.value&&n.unit===(key==='volume'?'t':'%')))
    }
  }
  assert.ok(fields.volume.related?.some(q=>lines.some(l=>l.ms===q.ms&&l.speaker==='user'&&l.text===q.quote)))
})

// Replay successive real prefixes. A future sentence in a stored result
// must never make an earlier turn look confirmed.
if(process.env.GLAS_TEST_LOCAL_OFFERS==='1')test('Архив · сумма, вес, общий НДС и голосовая сверка по отдельным ходам',async t=>{
  const res=await fetch('http://127.0.0.1:4343/api/state',{redirect:'error',signal:AbortSignal.timeout(6000)})
  assert.ok(res.ok)
  const state:State=await res.json()
  const {reviewAfterCall}=await import('../server/local-review.ts')
  const {indicators}=await import('../src/position-data.ts')
  let shared=0,quality=0,corrected=0,whole=0,unitless=0,turns=0
  for(const c of state.calls){
    if(!c.ended||c.status!=='answered'||!c.schema)continue
    const base=state.campaigns.find(p=>p.id===c.campaignId)?.config
    assert.ok(base)
    const cfg={...base,fields:c.schema.fields,stages:c.schema.stages,phone:{...base.phone,timezone:c.schema.timezone}}
    const lines=c.transcript
    const before=JSON.stringify(c)
    const review=(to:number)=>{
      const sample={...c,transcript:lines.slice(0,to+1),result:null,analysis:undefined}
      const out=reviewAfterCall(cfg,sample)
      assert.equal(out.analysis.status,'completed')
      assert.deepEqual(verifyResult(cfg,sample,out.result).items,out.result.items)
      return {...sample,...out}
    }
    const end=review(lines.length-1)
    for(const [i,l] of lines.entries()){
      if(l.speaker!=='user'||l.source==='local')continue
      const next=lines[i+1],answer=lines[i+2]
      if(/везде включ[её]но ндс/iu.test(l.text)&&cropIds(l.text).length>1){
        const prices=tradeNumbers(l.text).filter(n=>n.currency==='RUB')
        const named=cropIds(l.text)
        assert.equal(prices.length,named.length)
        for(const [j,id] of named.entries()){
          const owns=(it:typeof end.result.items[number])=>cropIds(String(it.fields.culture.value))[0]===id
          const row=end.result.items.find(owns)!.fields
          assert.equal(review(i).result.items.find(owns)?.fields.vat.value,null)
          assert.equal(row.price.value,prices[j].value)
          assert.equal(row.vat.ms,l.ms)
          assert.equal(row.vat.readbackMs,next.ms)
          assert.ok(!row.vat.confirmedMs&&row.vat.value&&l.text.includes(String(row.vat.value)))
          assert.ok(row.price.quote&&row.price.ms===l.ms&&cropIds(row.price.quote)[0]===id)
        }
        shared++
      }
      if(/процент.+клейковин/iu.test(l.text)&&/клейковин.+верно\?/iu.test(next?.text)&&/^да[.! ]*$/iu.test(answer?.text)){
        assert.ok(review(i+1).result.items.every(it=>it.fields.gluten.value==null))
        const rows=review(i+2).result.items.filter(it=>it.fields.gluten.value!=null)
        assert.equal(rows.length,1)
        const f=rows[0].fields.gluten
        assert.equal(f.value,tradeNumbers(l.text).find(n=>n.unit==='%')?.value)
        assert.deepEqual([f.ms,f.readbackMs,f.confirmedMs],[l.ms,next.ms,answer.ms])
        quality++
      }
      if(/^нет.+рублей с ндс/iu.test(l.text)&&/тонну/iu.test(next?.text)&&
         /^\d+,\s+\d{3}/u.test(answer?.text)&&/вс[её] верно/iu.test(lines[i+4]?.text)){
        const row=end.result.items.find(it=>it.fields.price.ms===l.ms)!.fields
        assert.equal(row.price.value,tradeNumbers(l.text)[0].value)
        assert.notEqual(row.price.value,tradeNumbers(lines[i-1].text)[0].value)
        for(const f of [row.price,row.vat]){
          assert.equal(f.readbackMs,lines[i+3].ms)
          assert.equal(f.confirmedMs,lines[i+4].ms)
        }
        assert.ok(!review(i+3).result.items.some(it=>it.fields.vat.confirmedMs===lines[i+4].ms))
        corrected++
      }
    }
    const first=lines.findIndex(l=>l.speaker==='user'&&/лям\s+(?:200|двести)/iu.test(l.text))
    if(first>=0){
      const basisAt=lines.findIndex((l,i)=>i>first&&l.speaker==='user'&&/за весь объ[её]м/iu.test(l.text))
      const confirmAt=lines.findIndex((l,i)=>i>first&&l.speaker==='user'&&/^вс[её] верно/iu.test(l.text)&&
        /миллион двести\?/iu.test(lines[i-1].text))
      if(basisAt<0&&confirmAt<0)continue
      for(let j=first;j<lines.length;j++){
        const items=review(j).result.items
        assert.ok(items.every(it=>it.fields.price.value==null))
        const named=items.filter(it=>it.amount)
        assert.equal(named.length,1)
        const spoken=named[0].amount!
        assert.equal(spoken.rubles,1_200_000)
        assert.equal(spoken.basis,basisAt>=0&&j>=basisAt?'lot':'unclear')
        assert.equal(spoken.confirmedMs,confirmAt>=0&&j>=confirmAt?lines[confirmAt].ms:undefined)
        turns++
      }
      if(basisAt>=0){
        const row=end.result.items.find(it=>it.amount)!
        const weight=indicators(end.result,end,row,cfg.fields).find(f=>f.id==='volume')!
        assert.ok(weight.ms!=null&&weight.ms<lines[basisAt].ms)
        assert.ok(tradeNumbers(weight.text).some(n=>n.unit==='t'))
        whole++
      }else unitless++
    }
    assert.ok(JSON.stringify(c)===before)
  }
  assert.ok(whole&&unitless&&shared&&quality&&corrected)
  t.diagnostic('Шагов с названной суммой '+turns+', общих условий НДС '+shared+', проверок качества '+quality+', исправлений цены '+corrected)
})

if(process.env.GLAS_TEST_LOCAL_OFFERS==='1')test('Архив · общий НДС привязан к сверенным ценам, спорные проценты сохраняют вопрос',async t=>{
  const res=await fetch('http://127.0.0.1:4343/api/state',{redirect:'error',signal:AbortSignal.timeout(6000)})
  assert.ok(res.ok)
  const state:State=await res.json()
  let groups=0,tax=0,quality=0
  for(const c of state.calls){
    if(!c.ended||c.status!=='answered'||!c.schema)continue
    const base=state.campaigns.find(p=>p.id===c.campaignId)?.config
    assert.ok(base)
    const cfg={...base,fields:c.schema.fields,stages:c.schema.stages,phone:{...base.phone,timezone:c.schema.timezone}}
    const {result,mentions}=localOfferDraft(cfg,c)
    for(const [i,l] of c.transcript.entries()){
      if(l.speaker!=='user'||l.source==='local')continue
      const shared=commonTax(l.text)
      if(shared){
        const prices=result.items.filter(it=>it.fields.price?.ms===l.ms&&it.fields.vat?.ms===l.ms)
        if(prices.length<2)continue
        const linked=mentions.filter(m=>m.field==='vat'&&m.ms===l.ms)
        assert.equal(linked.length,prices.length)
        for(const it of prices){
          const entry=linked.find(m=>m.itemId===it.itemId)
          assert.ok(entry?.status==='stated'&&entry.quote===it.fields.vat.quote&&entry.quote===shared)
          assert.ok(quoteSource([l],entry))
        }
        const before=localOfferDraft(cfg,{...c,transcript:c.transcript.slice(0,i+1)})
        assert.ok(!before.mentions.some(m=>m.field==='vat'&&m.ms===l.ms&&m.status==='stated'))
        groups++
      }
      const prompt=c.transcript[i-1]
      if(prompt?.speaker!=='assistant'||prompt.source==='local')continue
      const numbers=tradeNumbers(l.text)
      if(numbers.length!==1||numbers[0].unit!=='%'||/ндс|налог|протеин|влажност|клейковин|бел(?:ок|к)/iu.test(l.text))continue
      const q=answerPrompt(prompt.text)
      const key=/ндс/iu.test(q)?'vat':/класс/iu.test(q)&&/влажност/iu.test(q)?'quality':undefined
      if(!key)continue
      const partial=localOfferDraft(cfg,{...c,transcript:c.transcript.slice(0,i+1)})
      const linked=partial.mentions.filter(m=>m.ms===l.ms&&m.field===key)
      assert.equal(linked.length,1)
      const [m]=linked
      assert.ok(m.itemId&&m.status==='unclear'&&m.reason&&m.quote===l.text.trim())
      assert.ok(m.related?.some(p=>p.ms===prompt.ms&&p.quote===q))
      assert.ok(partial.result.items.some(it=>it.itemId===m.itemId))
      assert.ok(partial.result.items.every(it=>Object.values(it.fields).every(f=>f.ms!==l.ms)))
      if(key==='vat')tax++
      else quality++
    }
  }
  assert.ok(groups&&tax&&quality)
  t.diagnostic('Общих условий '+groups+', спорных ответов по НДС '+tax+', по качеству '+quality)
})

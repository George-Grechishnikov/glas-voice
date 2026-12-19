import assert from 'node:assert/strict'
import test from 'node:test'
import {parse} from 'csv-parse/sync'
import {indicators,isPrice} from '../src/position-data.ts'
import {serializeCards} from '../src/position-export.ts'
import {cardsFor} from '../src/activity.ts'
import type {State,Field} from '../shared.ts'

if(process.env.GLAS_TEST_POSITIONS==='1')test('Реальный архив · черновики отделены от цены в журнале, CSV и JSON',async t=>{
  const res=await fetch('http://127.0.0.1:4343/api/state',{redirect:'error',signal:AbortSignal.timeout(6000)})
  assert.ok(res.ok)
  const state:State=await res.json()
  let total=0,drafts=0,readbacks=0
  for(const call of state.calls){
    if(!call.result?.items.length||!call.ended||call.source!=='platform'||!call.contactId)continue
    const campaign=state.campaigns.find(c=>c.id===call.campaignId)
    if(!campaign)continue
    const before=JSON.stringify(call)
    const cards=cardsFor([],[call])
    const [json]=JSON.parse(serializeCards(cards,campaign,'json')).records
    const [header,...csv]:string[][]=parse(serializeCards(cards,campaign,'csv'),{delimiter:';',bom:true})
    assert.ok(json&&JSON.stringify(json.result)===JSON.stringify(call.result))
    assert.equal(csv.length,call.result.items.length)
    const schema=call.schema?.fields??campaign.config.fields
    for(const [i,item] of call.result.items.entries()){
      total++
      for(const row of indicators(call.result,call,item,schema)){
        const fact=item.fields[row.id]
        if(!fact)continue
        if(fact.value!=null&&fact.readbackMs!=null&&fact.confirmedMs==null){
          assert.ok(!row.note.includes('Подтверждено'))
          assert.ok(row.clips.some(c=>c.ms===fact.readbackMs&&c.speaker==='assistant'))
          readbacks++
        }
        if(!isPrice(row.id)||fact.value!=null)continue
        const label:string|undefined=campaign.config.fields.find(f=>f.id===row.id)?.label
        if(label)assert.equal(csv[i][header.indexOf(label)],'')
        assert.ok(!json.prices.some((p:{id:string,itemId:string})=>p.id===row.id&&p.itemId===item.itemId))
        if(row.kind!=='check')continue
        assert.ok(row.note&&!/[\d₽]/u.test(row.text))
        assert.ok(json.unconfirmed.some((m:{id:string,itemId:string,text:string})=>
          m.id===row.id&&m.itemId===item.itemId&&m.text===row.text))
        assert.ok(row.clips.some(c=>c.speaker==='user'&&csv[i][header.indexOf('Цитаты к черновикам')].includes(c.text)))
        drafts++
      }
    }
    assert.ok(JSON.stringify(call)===before)
  }
  assert.ok(total>0&&drafts>0)
  t.diagnostic('Позиций '+total+', неподтверждённых цен '+drafts+', пересказов без подтверждения '+readbacks)
})

// Re-run the actual extractor on an archived call in memory. Never
// populate amount, prices or timestamps in the fixture by hand.
if(process.env.GLAS_TEST_AMOUNT_CALL)test('Названная сумма и ставка сохраняют разные источники и единицы',async t=>{
  const res=await fetch('http://127.0.0.1:4343/api/state',{redirect:'error',signal:AbortSignal.timeout(6000)})
  assert.ok(res.ok)
  const state:State=await res.json()
  const original=state.calls.find(c=>c.id===process.env.GLAS_TEST_AMOUNT_CALL)
  assert.ok(original?.ended&&original.schema)
  const campaign=state.campaigns.find(c=>c.id===original.campaignId)
  assert.ok(campaign)
  const before=JSON.stringify(original)
  const {localReview}=await import('../server/local-review.ts')
  const {result,analysis}=localReview({...campaign.config,fields:original.schema.fields,
    stages:original.schema.stages,phone:{...campaign.config.phone,timezone:original.schema.timezone}},original)
  const call={...original,result,analysis}
  const cards=cardsFor([],[call])
  const [record]=JSON.parse(serializeCards(cards,campaign,'json')).records
  const [header,...csv]:string[][]=parse(serializeCards(cards,campaign,'csv'),{delimiter:';',bom:true})
  const schema=original.schema?.fields??campaign.config.fields
  const inCsv=(i:number,label:string)=>csv[i][header.indexOf(label)]
  let count=0,readbacks=0
  for(const [i,item] of result.items.entries()){
    const rows=indicators(result,call,item,schema)
    for(const entry of rows){
      for(const clip of entry.clips.filter(v=>v.speaker))
        assert.ok(original.transcript.some(l=>l.ms===clip.ms&&l.speaker===clip.speaker&&l.text.includes(clip.text)))
      const fact=item.fields[entry.id]
      if(fact?.readbackMs!=null&&fact.confirmedMs==null){
        assert.equal(entry.note,'Со слов продавца')
        assert.ok(entry.clips.some(c=>c.ms===fact.readbackMs&&c.speaker==='assistant'))
        readbacks++
      }
    }
    const row=rows.find(v=>v.id==='offer_amount')
    const amount=item.amount
    if(!amount){
      assert.equal(inCsv(i,'Названная сумма, ₽'),'')
      assert.ok(!row)
      continue
    }
    count++
    assert.ok(row&&!row.text.includes('/т')&&row.text.endsWith('₽'))
    assert.equal(Number(row.text.replace(/[\s₽]/gu,'')),amount.rubles)
    assert.equal(inCsv(i,'Названная сумма, ₽'),String(amount.rubles))
    assert.equal(inCsv(i,'За что названа сумма'),row.note)
    assert.ok(inCsv(i,'Сумма · цитаты с ролями').includes(amount.quote))
    const exported=record.amounts.find((p:{itemId:string})=>p.itemId===item.itemId)
    assert.equal(exported.rubles,amount.rubles)
    assert.equal(exported.basis,amount.basis)
    if(amount.basis!=='tonne'){
      const field:Field|undefined=campaign.config.fields.find(f=>f.id==='price')
      assert.ok(field)
      assert.equal(row.note,amount.basis==='lot'?'За всю партию':'Уточнить, за тонну или партию')
      assert.equal(item.fields.price.value,null)
      assert.equal(inCsv(i,field.label),'')
      assert.ok(!record.prices.some((p:{id:string,itemId:string})=>p.id==='price'&&p.itemId===item.itemId))
    }
  }
  assert.ok(count>0&&count===record.amounts.length)
  assert.ok(JSON.stringify(original)===before)
  t.diagnostic('Отдельных сумм '+count+', пересказов без подтверждения '+readbacks)
})

import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {resolve} from 'node:path'
import test from 'node:test'
import {appointment,numericText,tradeNumbers} from '../server/analysis-language.ts'
import type {Config} from '../shared.ts'

// Exact excerpts from the supplied purchasing script and specification.
// No contact, order, call, transcript, or model response is manufactured.
const one=(phrase:string)=>{
  const parsed=tradeNumbers(phrase)
  assert.equal(parsed.length,1,phrase)
  const [n]=parsed
  assert.ok(numericText(phrase).split(' ').includes(String(n.value)))
  assert.equal(n.superseded,false)
  return n
}

test('Агроцентр, стр. 1 · единица перед числом, дроби и проценты',()=>{
  assert.deepEqual(one('Тонн четыреста.'),{role:'volume',value:400,unit:'t',superseded:false})
  const protein=one('Двенадцать с половиной.')
  assert.equal(protein.value,12.5)
  assert.equal(protein.unit,'missing')
  assert.equal(protein.role,'other')
  assert.equal(numericText('Двенадцать с половиной.'),'12.5 .')
  assert.deepEqual(one('Тринадцать процентов.'),{role:'percent',value:13,unit:'%',superseded:false})
  const gluten=one('Двадцать три.')
  assert.equal(gluten.value,23)
  assert.equal(gluten.unit,'missing')
  assert.deepEqual(tradeNumbers('Сколько тонн готовы продать?'),[])
})

test('Агроцентр, стр. 1 · короткий ответ остаётся без масштаба и единицы до сверки',()=>{
  const brief=one('Ну, по пятнадцать.')
  assert.equal(brief.value,15)
  assert.equal(brief.role,'price')
  assert.equal(brief.unit,'missing')
  assert.equal(brief.basis,undefined)
  assert.equal(brief.currency,undefined)
  const withoutWeight=one('Пятнадцать тысяч рублей')
  assert.equal(withoutWeight.currency,'RUB')
  assert.equal(withoutWeight.basis,undefined)
  assert.equal(withoutWeight.unit,'missing')
  const readback=one('Пятнадцать тысяч рублей за тонну, верно?')
  assert.equal(readback.value,15000)
  assert.equal(readback.unit,'RUB/t')
  assert.equal(readback.basis,'t')
  const summary=tradeNumbers('Четыреста тонн по пятнадцать тысяч без НДС, самовывоз из Гиагинской.')
  assert.deepEqual(summary.map(n=>[n.role,n.value,n.unit]),[['volume',400,'t'],['price',15000,'missing']])
})

test('Агроцентр, стр. 2 · чужая цена и разница сохраняют исходную размерность',()=>{
  const bid=one('Вчера по четырнадцать с половиной за кило давали.')
  assert.equal(bid.value,14.5)
  assert.equal(bid.role,'price')
  assert.equal(bid.unit,'missing')
  assert.equal(bid.basis,'kg')
  const gap=one('Ещё бы полрубля за кило, и я бы отдал.')
  assert.equal(gap.value,0.5)
  assert.equal(gap.role,'price')
  assert.equal(gap.currency,'RUB')
  assert.equal(gap.unit,'RUB/kg')
  assert.equal(gap.basis,'kg')
  const note=tradeNumbers('Предложение другого покупателя — 14 500 ₽/т. Продавец подтвердил 15 000 ₽/т без НДС с места.')
  assert.deepEqual(note.map(n=>[n.value,n.unit,n.superseded]),[[14500,'RUB/t',false],[15000,'RUB/t',false]])
})

test('Агроцентр, стр. 2 · косвенные падежи и пропущенные тысячи отмечены как сокращение',()=>{
  for(const [text,amount] of [
    ['Ниже четырнадцати восьмисот даже разговаривать не буду.',14800],
    ['Четырнадцать восемьсот — это с НДС или без?',14800],
    ['Тогда четырнадцать шестьсот.',14600]
  ] as const){
    const n=one(text)
    assert.equal(n.value,amount)
    assert.equal(n.unit,'missing')
    assert.equal(n.role,'price')
    assert.equal(n.shorthand,'thousands')
  }
  const spoken=one('Четырнадцать тысяч шестьсот с места.')
  assert.equal(spoken.value,14600)
  assert.equal(spoken.shorthand,undefined)
  assert.equal(spoken.unit,'missing')
})

test('ТЗ, стр. 3 · группировка тысяч, цена и масса в колонках с разными единицами',()=>{
  for(const [text,qty,price] of [['Пшеница 40 т 15 000',40,15000],['Ячмень 12 т 12 500',12,12500]] as const){
    const numbers=tradeNumbers(text)
    assert.deepEqual(numbers.map(n=>[n.value,n.unit]),[[qty,'t'],[price,'missing']])
  }
})

test('Агроцентр, стр. 3 · календарный месяц и неопределённое время',t=>{
  const profile=resolve(import.meta.dirname,'../server/procurement.json')
  let config:Config
  try { config=JSON.parse(readFileSync(profile,'utf8')) }
  catch(e) { if((e as NodeJS.ErrnoException).code==='ENOENT')return t.skip('Нет локального профиля «Агроцентр»'); throw e }
  const start=process.env.GLAS_TEST_CALL_STARTED
  if(!start)return t.skip('Требуется исходное время звонка')
  const when=appointment('Пока не продаю. Наберите через месяц',start,config.phone)
  assert.ok(when)
  assert.equal(when.date,Temporal.Instant.from(start).toZonedDateTimeISO(config.phone.timezone).toPlainDate().add({months:1}).toString())
  assert.equal(when.explicitDay,true)
  assert.equal(when.explicitTime,false)
  const local=Temporal.Instant.from(when.utc).toZonedDateTimeISO(config.phone.timezone)
  assert.equal(local.toPlainTime().toString({smallestUnit:'minute'}),config.phone.start)
  assert.equal(appointment('Завтра после обеда.',start,config.phone),null)
  assert.equal(appointment('Я сейчас занят',start,config.phone),null)
})

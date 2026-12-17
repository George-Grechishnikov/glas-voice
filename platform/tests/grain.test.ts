import {test} from 'node:test'
import assert from 'node:assert/strict'
import {GrainMemory,quote,type Price} from '../server/grain.ts'
import {sentences} from '../server/gigachat.ts'

const offer='Есть 200 тонн пшеницы по 15 тысяч рублей за тонну без НДС.'
test('Исправление меняет только объём, обе суммы остаются в своей партии',()=>{
 const m=new GrainMemory()
 m.accept(offer)
 m.accept('Нет, поправка. 120 тонн. Цена тоже.')
 const answer=m.accept('Отброска из Краснодара. Какой объём и цену записали?')
 assert.match(answer!,/120 тонн.*15000.*без НДС/)
 assert.equal(m.lot.place,'краснодар')
 m.accept('Ещё одна партия, 40 тонн ячменя по 12000 рублей с НДС.')
 assert.equal(m.lots.length,2)
 assert.equal(m.lot.price,'12000')
 assert.equal(m.lot.place,'')
 assert.match(m.accept('Что по первой партии записали?')!,/120 тонн.*15000/)
})
test('Спрашивает только неизвестное, не повторяет вопрос после ответа или паузы',()=>{
 const m=new GrainMemory(),seen=new Set()
 for(const input of ['Вы закупаете пшеницу?',offer,'Не знаю','Да','Угу']){
  const answer=m.accept(input)!
  if(!answer.includes('?'))continue
  assert.ok(!seen.has(answer))
  m.mark(answer);seen.add(answer)
 }
 assert.equal(seen.size,3)
 assert.doesNotMatch(m.safeModel('Какой объём вы предлагаете?'),/объём/)
 assert.doesNotMatch(m.safeModel('Мы купим по 13500 рублей.'),/13500/)
})
test('Прямой отказ прекращает диалог',()=>{
 for(const refusal of ['Не звоните мне','Не продаю','Мне неинтересно']){
  const m=new GrainMemory()
  assert.match(m.accept(refusal)!,/свидания/)
  assert.equal(m.accept('Алло'),'')
 }
})
test('Цена требует совпадения культуры, региона, срока и условий НДС',()=>{
 const m=new GrainMemory()
 m.accept(offer);m.accept('Отгрузка из Краснодара.')
 const row:Price={crop:'пшеница',place:'Краснодар',rubles:14100,vat:'без НДС',from:'2026-12-15',until:'2026-12-20'}
 const ask=(prices:Price[])=>quote(prices,m.lot,'2026-12-18')
 assert.match(ask([row]),/14100/)
 for(const rows of [[],[row,row],[{...row,until:'2026-12-17'}],[{...row,place:'Омск'}],[{...row,crop:'рожь'}],[{...row,vat:'с НДС' as const}]]){
  assert.doesNotMatch(ask(rows),/14100/)
 }
})
test('Поток GigaChat выдерживает разрывы UTF-8 и границ событий',async()=>{
 const stream=new ReadableStream({start(controller){
  const raw='data: {"choices":[{"delta":{"content":"Добрый "}}]}\r\n\r\ndata: {"choices":[{"delta":{"content":"день!"}}]}\n\ndata: [DONE]\n\n'
  for(const b of Buffer.from(raw))controller.enqueue(Uint8Array.of(b))
  controller.close()
 }})
 const received=[]; for await(const s of sentences(new Response(stream)))received.push(s)
 assert.deepEqual(received,['Добрый день!'])
})

test('Налог на границе двух реплик и ответ без повторного вопроса',()=>{
 const m=new GrainMemory()
 const first=m.accept('Пшеница 200 тонн по 15 тысяч рублей без')!
 assert.equal(first,'Откуда отгрузка?')
 m.mark(first)
 m.accept('НДС. Нет, поправка. 120 тонн. Цена тоже.')
 assert.match(m.summary(),/120 тонн, 15000 рублей за тонну, без НДС/)
 assert.doesNotMatch(m.next(),/Откуда|НДС/)
})
for(const crop of ['пшеница','ячмень','кукуруза','соя','рожь']){
 for(const [initial,corrected,price] of [[40,30,11000],[100,80,12500],[20,12,8000],[300,320,15000],[1000,900,21000],[60,62,12450]]){
  test(crop+' · исправление '+initial+' → '+corrected,()=>{
   const m=new GrainMemory()
   const q=m.accept(crop+', '+initial+' тонн, '+price+' рублей за тонну с НДС.')!
   m.mark(q)
   assert.equal(m.lot.crop,crop)
   assert.equal(q,'Откуда отгрузка?')
   const reply=m.accept('Поправка: '+corrected+' тонн. Цена та же.')!
   assert.equal(m.lot.volume,String(corrected))
   assert.equal(m.lot.price,String(price))
   assert.equal(m.lot.vat,'с НДС')
   assert.notEqual(reply,q)
   const next=m.accept('Отгрузка из Омска.')!
   assert.equal(next,'Когда можно отгрузить?')
   assert.equal(m.lot.place,'омск')
   m.mark(next)
   assert.doesNotMatch(m.safeModel('Когда отгрузите?'),/Когда/)
  })
 }
}
test('Числительные прописью и коррекция без повторной цены',()=>{
 const m=new GrainMemory()
 m.accept('Продаю двести тонн пшеницы по пятнадцать тысяч пятьсот рублей за тонну.')
 m.accept('Нет, сто двадцать тонн.')
 assert.equal(m.lot.volume,'120')
 assert.equal(m.lot.price,'15500')
})

test('Ответы на возражения, отказ и разговор с занятым поставщиком',()=>{
 const m=new GrainMemory()
 const question=m.accept('Мало даёте, цена низкая.')!
 m.mark(question)
 assert.match(question,/цену/)
 assert.doesNotMatch(m.accept('Не устраивает цена.')!,/\?/)
 assert.match(m.accept('Сейчас занят, нет времени.')!,/свидания/)
 assert.equal(m.ended,true)
})
test('Справочный вопрос не перезаписывает партию и не подменяет прайс',()=>{
 const m=new GrainMemory()
 m.accept(offer)
 const snapshot={...m.lot}
 assert.match(m.accept('Зачем вам знать влажность?')!,/храниться/)
 assert.deepEqual(m.lot,snapshot)
 assert.match(m.accept('Ваша цена на сегодня?')!,/нет/)
 assert.equal(m.accept('Как обычно перевозят зерно?'),null)
})

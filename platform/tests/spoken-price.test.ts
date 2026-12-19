import test from 'node:test'
import assert from 'node:assert/strict'
import {priceCheck} from '../server/spoken-price.ts'
import {tradeNumbers} from '../server/analysis-language.ts'

// Агроцентр, dialogues 5 and 26. The two proposals are verbatim text
// probe outputs, not data to inject into the live conversation.
const question='Сколько за тонну хотите?'
const pickup='А если мы сами заберём, сколько будет за тонну?'
const answer='Тринадцать двести.'
const proposed='Кукуруза, 1320 рублей за тонну, с места?'

test('Агроцентр · краткая цена сохраняет разрядность, культуру и самовывоз',()=>{
  const check=priceCheck(answer,question)
  assert.ok(check)
  assert.equal(check.amount,13200)
  const spoken=check.guard(proposed)
  assert.equal(spoken,'Кукуруза, тринадцать тысяч двести рублей за тонну, с места?')
  assert.equal(check.guard(spoken),spoken)
  assert.equal(check.guard('Кукуруза тринадцать тысяч двести рублей с места?'),
    'Кукуруза, тринадцать тысяч двести рублей за тонну с места?')
  assert.deepEqual(tradeNumbers(spoken),[{
    value:check.amount,role:'price',unit:'RUB/t',currency:'RUB',basis:'t',superseded:false
  }])
})

test('Агроцентр · сверка при самовывозе получает единицу из вопроса',()=>{
  const check=priceCheck('Тогда двенадцать триста.',pickup)
  assert.ok(check)
  assert.equal(check.amount,12300)
  const spoken=check.guard('Двенадцать тысяч триста рублей с места?')
  assert.equal(spoken,'Двенадцать тысяч триста рублей за тонну с места?')
  assert.equal(check.guard(spoken),spoken)
})

test('Агроцентр · явная рублёвая цена и явно названные тысячи',()=>{
  assert.equal(priceCheck('Тридцать пять тысяч.','Понял. Сколько за тонну хотите?')?.amount,35000)
  const check=priceCheck('Пятнадцать тысяч рублей',question)
  assert.ok(check)
  assert.equal(check.amount,15000)
  const spoken='Пятнадцать тысяч рублей за тонну, верно?'
  assert.equal(check.guard(spoken),spoken)
})

// Exact excerpts from the supplied purchasing script and dialogue file.
test('Агроцентр · нет автоматической правки массы, диапазона, нескольких цен и оговорок',()=>{
  const check=priceCheck(answer,question)
  assert.ok(check)
  for(const sample of [
    'Тонн четыреста.','Тринадцать процентов.','Ну, по пятнадцать.','Двенадцать с половиной.',
    'Ещё бы полрубля за кило, и я бы отдал.',
    'Смотрю от тридцати до тридцати двух, пока не решил.',
    'Мне вчера двенадцать тысяч предлагали, я не согласился.',
    'Тринадцать тысяч с доставкой до элеватора в Майкопе.',
    'Если заберёте все девяносто, отдам по шестнадцать семьсот. Частями будет дороже.',
    'Пятнадцать тысяч с НДС. Ячмень по двенадцать тысяч, тоже с НДС.',
    'Пятнадцать тысяч без НДС.','По… [шум].'
  ]){
    assert.equal(priceCheck(sample,question),undefined,sample)
    assert.equal(check.guard(sample),sample)
  }
  for(const other of [
    'Сколько тонн готовы продать?','А за эту пшеницу вам уже что-нибудь предлагали с места?',
    'Четырнадцать тысяч восемьсот за тонну, ниже не рассматриваете?',
    'Шестнадцать тысяч семьсот за тонну при самовывозе всех девяноста тонн?',
    'Четырнадцать восемьсот — это с НДС или без?',proposed
  ]){
    assert.equal(priceCheck(answer,other),undefined,other)
    if(other!==proposed)assert.equal(check.guard(other),other)
  }
})

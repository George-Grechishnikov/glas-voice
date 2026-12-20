import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { QuestionHistory } from '../../sip-lab/voice/intro-state.ts'
import { numberRepair } from '../../sip-lab/voice/repair.ts'
import { asksInclusion, taxDirection } from '../language/tax.ts'
import type { Config } from '../shared.ts'
import type { Spoken } from '../server/conversation-patterns.ts'
import { supportTurn } from '../server/giga-turn.ts'
import { livePlan } from '../server/live-conversation.ts'

// Isolated prompts only. Keep the underlying transcript and offer private.
test('Спорные проценты после вопроса о НДС не вызывают повтор всей цены', () => {
  const prompt = 'Эта цена включает НДС?'
  const repair = numberRepair(prompt, 'Да, это с НТС')
  assert.ok(asksInclusion(repair))
  assert.doesNotMatch(repair, /число|сумму|\d/iu)
  assert.equal(taxDirection('Да, это с НТС', true), undefined)
  assert.equal(taxDirection('двадцать процентов ндс', true), undefined)
})

test('Короткий ответ выбирает режим НДС только после прямого положительного вопроса', () => {
  for (const prompt of ['Эта цена включает НДС?', 'НДС включён в указанную вами цену?']) {
    assert.equal(taxDirection('Да.', asksInclusion(prompt)), true)
    assert.equal(taxDirection('Нет.', asksInclusion(prompt)), false)
  }
  for (const prompt of ['Эта цена не включает НДС?', 'Цена с НДС или без?', 'Как учтён налог?']) {
    assert.equal(taxDirection('Да.', asksInclusion(prompt)), undefined)
  }
})

test('Просьба назвать окончательную цену меняет тему даже без вопросительного знака', () => {
  const heard = new QuestionHistory()
  heard.confirm('НДС включён в указанную вами цену?')
  heard.confirm('Тогда уточните, пожалуйста, окончательную цену с учётом всех налогов.')
  const repair = numberRepair(heard.lastHeard, 'Ну, мы')
  assert.match(repair, /сумму/iu)
  assert.doesNotMatch(repair, /налог|ндс|\d/iu)
})

const config: Config = JSON.parse(readFileSync(new URL('../server/procurement.json', import.meta.url), 'utf8'))
const assistant = (text: string): Spoken => ({ speaker: 'assistant', text })
const seller = (text: string): Spoken => ({ speaker: 'user', text })
function exchange(prior: Spoken[], words: string, lastQuestion: string) {
  const history = [...prior, seller(words)]
  const previous = prior.findLast(line => line.speaker === 'user')?.text ?? ''
  const plan = livePlan(history, words, lastQuestion, previous, config.phone.timezone,
    undefined, undefined, config.phone.voice, false, config)
  return { history, plan, backup: supportTurn(plan, history, words, lastQuestion).backup?.text }
}

test('Короткий отклик после открытого вопроса не считается названием товара', () => {
  const prompt = 'Что у вас сейчас есть на продажу?'
  const { backup } = exchange([assistant(prompt)], 'Угу.', prompt)
  assert.match(backup ?? '', /культур/iu)
  assert.equal(exchange([assistant(prompt)], 'Не звоните.', prompt).plan.move, 'stop')
})

test('После неясного ответа о качестве один раз выясняем название показателя', () => {
  const question = 'Хорошо, а результаты анализа качества какие?'
  const unclear = 'Десяточка.'
  const { history, plan, backup } = exchange([assistant(question)], unclear, question)
  const repair = plan.guard('Цена за тонну с места какая?')
  assert.equal(backup, repair)
  assert.match(repair, /показатель качества\?/u)
  assert.doesNotMatch(repair, /белок|протеин|влажност|процент|класс|\d/iu)
  assert.equal(plan.guard(question), '')
  const prompted = [...history, assistant(repair)]
  for (const reply of ['Не знаю.', 'Нет.', unclear]) {
    const after = exchange(prompted, reply, repair)
    assert.doesNotMatch(after.plan.guard(repair), /показател|качеств|анализ/iu)
  }
  assert.equal(exchange(prompted, 'Перезвоните.', repair).plan.move, 'time')
  assert.equal(exchange(prompted, 'Я занят.', repair).plan.move, 'time')
  assert.equal(exchange(prompted, 'Не звоните.', repair).plan.move, 'stop')
})

test('Короткое возражение после благодарности не относится к старому вопросу о цене', () => {
  const tax = 'НДС включён в указанную вами цену?'
  const { plan, backup } = exchange([assistant('Благодарю за информацию.')], 'нет', tax)
  const output = plan.guard('Тогда уточните, пожалуйста, окончательную цену с учётом всех налогов.')
  assert.equal(backup, output)
  assert.match(output, /поправить\?/u)
  assert.doesNotMatch(output, /цен|налог|ндс|тонн/iu)
  assert.notEqual(exchange([assistant(tax)], 'нет', tax).plan.move, 'clarifyDetail')
})

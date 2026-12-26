import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFile } from 'node:fs/promises'
import type { Rule, State } from '../shared.ts'
import { agro } from '../server/domain.ts'
import { procurement } from '../server/commercial.ts'
import { ruleIssue } from '../src/editor-model.ts'
import { actionLabel, conditionLabel, limitedToOffers, names, precedingRule, priceGuard, prioritize, switchField } from '../src/rule-routing.ts'

const config = agro()
const [guard] = config.rules
const price = config.fields.find(f => f.id === guard.field)!
const culture = config.fields.find(f => f.id === 'culture')!

test('Встроенное правило цены отличается от обычного назначения менеджеру', () => {
  assert.ok(priceGuard(guard))
  assert.equal(limitedToOffers(config, guard), procurement(config))
  assert.ok(conditionLabel(price, guard).includes(price.label))
  assert.notEqual(actionLabel(guard), names.manager_review)
  const copy = { ...guard, id: guard.id + '_copy' }
  assert.equal(actionLabel(copy), names.manager_review)
  assert.equal(limitedToOffers(config, copy), false)
  assert.equal(actionLabel(guard, 'complete'), names.complete)
})

test('Смена числового поля на текст не публикует условие «Не заполнено»', () => {
  for (const op of ['lt', 'gt'] as const) {
    const changed = { ...guard, ...switchField(culture, op) }
    assert.equal(changed.field, culture.id)
    assert.equal(changed.op, 'eq')
    assert.ok(ruleIssue(config, changed))
    assert.equal(switchField(price, op).op, op)
  }
})

test('Уточнённое условие можно поднять перед общим, не меняя порядок остальных', () => {
  const first = { ...guard, id: culture.id, field: culture.id, op: 'filled' as const }
  const exact = { ...first, id: culture.id + '_eq', op: 'eq' as const, value: culture.label }
  const rules = [first, guard, exact]
  assert.equal(precedingRule({ ...config, rules }, 2), 0)
  const raised = prioritize(rules, 2, 0)
  assert.deepEqual(raised, [exact, first, guard])
  assert.deepEqual(rules, [first, guard, exact])
  assert.equal(precedingRule({ ...config, rules: raised }, 1), -1)
  assert.equal(precedingRule({ ...config, rules: [exact, { ...exact, value: exact.value.toUpperCase() }] }, 1), 0)
})

const snapshot = process.env.GLAS_CRM_STATE
test('Границы правил по числам из записанных позиций CRM', {
  skip: !snapshot && 'Для интеграционной проверки нужен GLAS_CRM_STATE'
}, async t => {
  const state: State = JSON.parse(await readFile(snapshot!, 'utf8'))
  let checked = 0
  for (const campaign of state.campaigns) {
    const lots = state.calls.filter(call => call.campaignId === campaign.id).flatMap(call => call.result?.items ?? [])
    for (const field of campaign.config.fields.filter(f => f.type === 'number' && f.scope === 'item')) {
      const values = lots.map(lot => lot.fields[field.id]?.value).filter(v => typeof v === 'number').slice(0, 32)
      for (const op of ['gt', 'lt'] as const) for (const threshold of values) for (const value of values) {
        const range: Rule = { ...guard, id: field.id + '_' + op, op, field: field.id, stageId: '', value: String(threshold) }
        const exact: Rule = { ...range, id: field.id + '_eq', op: 'eq', value: String(value) }
        const inside = op === 'gt' ? value > threshold : value < threshold
        assert.equal(precedingRule({ ...campaign.config, rules: [range, exact] }, 1), inside ? 0 : -1)
        checked++
      }
    }
  }
  if (!checked) t.skip('В архиве нет числовых значений позиций')
  else t.diagnostic('Проверено сравнений — ' + checked)
})

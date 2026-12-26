import { test } from 'node:test'
import assert from 'node:assert/strict'
import { agro } from '../server/domain.ts'
import { fieldRole, roleProblem } from '../field-roles.ts'
import { changeFieldType, fieldWarnings, optionRuleIds, renameOptionRules } from '../src/field-settings.ts'

const { fields } = agro()
const culture = fields.find(f => f.id === 'culture')!
const quality = fields.find(f => f.id === 'quality')!
const price = fields.find(f => f.id === 'price')!

test('Смена типа снимает несовместимое назначение и сохраняет совместимое', () => {
  const bound = { ...price, role: 'price' }
  const next = { ...bound, ...changeFieldType(bound, 'boolean') }
  assert.equal(next.role, undefined)
  assert.equal(fieldRole(next), undefined)
  assert.equal(roleProblem([next]), '')
  const title = { ...quality, role: 'item_anchor' }
  assert.equal(fieldRole({ ...title, ...changeFieldType(title, 'enum') }), 'item_anchor')
  const unbound = { ...price, role: 'custom' }
  assert.equal(({ ...unbound, ...changeFieldType(unbound, 'text') }).role, 'custom')
})

test('Редактор и публикация одинаково определяют конфликты назначений', () => {
  const title = { ...quality, role: 'item_anchor' }
  const secondPrice = { ...quality, role: 'price', type: price.type }
  for (const pair of [[culture, title], [price, secondPrice]]) {
    assert.ok(roleProblem(pair))
    assert.deepEqual([...fieldWarnings(pair).warnings.keys()], pair.map(field => field.id))
  }
  const custom = { ...culture, role: 'custom' }
  assert.equal(fieldWarnings([custom]).hasAnchor, false)
  assert.equal(fieldWarnings([custom, title]).hasAnchor, true)
  assert.equal(fieldWarnings([custom, title]).warnings.size, 0)
  assert.equal(roleProblem([custom, title]), '')
  assert.equal(fieldWarnings(fields).warnings.size, 0)
})

test('Фильтр ошибок находит обе стороны конфликта между началом позиции и полями зерна', () => {
  const title = { ...quality, role: 'item_anchor' }
  const contact = fields.find(f => f.scope === 'contact')!
  const { warnings } = fieldWarnings([title, price, contact])
  assert.ok(roleProblem([title, price]))
  assert.ok(warnings.has(title.id))
  assert.ok(warnings.has(price.id))
  assert.ok(!warnings.has(contact.id))
})

test('Переименование меняет только правило выбранного значения даже через пустой и совпадающий вариант', () => {
  const options = [culture.label, price.label]
  const list = { ...quality, type: 'enum' as const, options }
  const rules = [culture, price].map(f => ({
    ...agro().rules[0], id: f.id, field: list.id, op: 'eq' as const, value: f.label
  }))
  const ids = optionRuleIds(list, culture.label, rules)
  assert.deepEqual(ids, [culture.id])
  const cleared = renameOptionRules(rules, ids, culture.label, '')
  const same = renameOptionRules(cleared, ids, '', price.label)
  const updated = renameOptionRules(same, ids, price.label, ' ' + quality.label + ' ')
  assert.deepEqual(updated.map(r => r.value), [quality.label, price.label])
  assert.deepEqual(optionRuleIds({ ...list, options: [price.label, price.label] }, price.label, same), [])
  assert.deepEqual(optionRuleIds(list, '', cleared), [])
})

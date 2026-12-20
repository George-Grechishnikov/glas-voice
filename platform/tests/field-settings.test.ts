import { test } from 'node:test'
import assert from 'node:assert/strict'
import { agro } from '../server/domain.ts'
import { fieldRole, roleProblem } from '../field-roles.ts'
import { changeFieldType, fieldWarnings } from '../src/field-settings.ts'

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

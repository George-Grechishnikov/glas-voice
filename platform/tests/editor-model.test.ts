import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fieldRole } from '../field-roles.ts'
import { agro, validate } from '../server/domain.ts'
import type { Field, Rule } from '../shared.ts'
import { copyField, earlierMatch, fieldIssue, newRule, ruleIssue, schemaIssue, swapped } from '../src/editor-model.ts'
import { insertBlock, moveBlock, parseBlocks, removeBlock, serializeBlocks } from '../src/script-blocks.ts'

const config = agro()
const { instructions, goal, manager, fields, stages } = config

test('Свободный текст проходит через блоки без изменения символов и разделителей', () => {
  for (const text of ['', instructions, '\r\n' + instructions, goal + '\r\n \t\r\n' + instructions + '\n\n', manager + '\n' + goal]) {
    assert.equal(serializeBlocks(parseBlocks(text)), text)
  }
  const blocks = parseBlocks(manager + '\r\n  \r\n' + goal + '\n\n\n' + instructions)
  assert.equal(blocks.length, 3)
  const reordered = moveBlock(blocks, 2, 0)
  assert.equal(serializeBlocks(reordered), instructions + '\r\n  \r\n' + manager + '\n\n\n' + goal)
  assert.deepEqual(moveBlock(reordered, 0, 2), blocks)
  assert.equal(serializeBlocks(removeBlock(blocks, 0)), goal + '\n\n\n' + instructions)
})

test('Вставка, копирование и удаление блока не правят исходный текст', () => {
  const blocks = parseBlocks(instructions)
  const inserted = insertBlock(blocks, 0, 'goal', goal)
  assert.equal(serializeBlocks(inserted), instructions + '\n\n' + goal)
  assert.deepEqual(removeBlock(inserted, 1), blocks)
  assert.equal(serializeBlocks(blocks), instructions)
  assert.equal(validate({ ...config, instructions: serializeBlocks(inserted) }).instructions, serializeBlocks(inserted))
})

test('Копия сохраняет структуру, а назначение и связанные правила остаются у исходного поля', () => {
  const original = fields.find(field => field.id === config.rules[0].field)!
  const first = copyField(fields, original, 'copy')
  const second = copyField([...fields, first], original, 'second')
  assert.notEqual(first.label, second.label)
  assert.equal(fieldRole(first), undefined)
  assert.equal(first.required, original.required)
  assert.equal(first.type, original.type)
  const draft = validate({ ...config, fields: [...fields, first, second] })
  assert.deepEqual(draft.rules, config.rules)
  assert.equal(draft.rules[0].field, original.id)
})

test('Сортировка одного раздела не сдвигает соседние разделы и не меняет связи', () => {
  const [a, b] = fields.filter(f => f.scope === 'item')
  const contact = fields.find(f => f.scope === 'contact')!
  const mixed = [a, contact, b]
  assert.deepEqual(swapped(mixed, b.id, a.id), [b, contact, a])
  assert.deepEqual(mixed, [a, contact, b])
  assert.equal(swapped(mixed, b.id), mixed)
})

test('Редактор показывает ссылки на потерянные значения и ошибки до отправки на публикацию', () => {
  const field: Field = { ...fields[0], type: 'enum', role: 'custom', options: stages.map(s => s.label) }
  const schema = { ...config, fields: [field] }
  const rule: Rule = { ...newRule('condition', field.id, stages[0].id), op: 'eq', value: stages[0].label }
  assert.equal(fieldIssue(field), '')
  assert.equal(ruleIssue(schema, rule), '')
  assert.ok(fieldIssue({ ...field, options: [rule.value, ' ' + rule.value] }))
  assert.ok(fieldIssue({ ...field, options: [''] }))
  assert.ok(ruleIssue({ ...schema, stages: stages.slice(1) }, rule))
  assert.ok(ruleIssue({ ...schema, fields: [] }, rule))
  assert.ok(ruleIssue(schema, { ...rule, op: 'gt' }))
  assert.ok(ruleIssue(schema, { ...rule, value: '' }))
  assert.ok(ruleIssue({ ...schema, fields: [{ ...field, options: field.options?.slice(1) }] }, rule))
  assert.equal(validate({ ...schema, rules: [rule] }).rules[0].value, rule.value)
})

test('Приоритеты отмечают пересечение условий и пересчитываются после перестановки', () => {
  const base = config.rules[0]
  const filled: Rule = { ...base, id: 'filled', op: 'filled' }
  const eq: Rule = { ...base, id: 'equal', op: 'eq', value: String(config.phone.interval) }
  const rules = [base, filled, eq]
  assert.equal(earlierMatch({ ...config, rules }, 1), -1)
  assert.equal(earlierMatch({ ...config, rules }, 2), 1)
  assert.equal(earlierMatch({ ...config, rules: swapped(rules, eq.id, filled.id) }, 1), -1)
  assert.equal(earlierMatch({ ...config, rules: [base, { ...base, id: 'copy' }] }, 1), 0)
})

test('Проверка перед предварительным разбором отклоняет незавершённую схему', () => {
  assert.equal(schemaIssue(config), '')
  const unfinished = [
    { ...config, fields: [] },
    { ...config, stages: [] },
    { ...config, stages: stages.with(0, { ...stages[0], label: ' ' }) },
    { ...config, fields: fields.with(0, { ...fields[0], label: '' }) },
    { ...config, rules: [{ ...config.rules[0], field: '' }] }
  ]
  for (const draft of unfinished) {
    assert.ok(schemaIssue(draft))
    assert.throws(() => validate(draft))
    assert.doesNotThrow(() => validate(draft, false))
  }
})

import test from 'node:test'
import assert from 'node:assert/strict'
import { agro, campaign, validate } from '../server/domain.ts'
import { createDraft } from '../server/campaign-creation.ts'
import { changes } from '../src/campaign-review.ts'

test('Блоки CRM сохраняют порядок, переживают копирование и не меняют схему прежних версий', () => {
  const preset = agro()
  const block = { id: preset.fields[0].id, title: preset.name, fields: preset.fields.slice(0, 4).reverse().map(f => f.id) }
  const saved = validate({ ...preset, crmBlocks: [block] })
  assert.deepEqual(saved.crmBlocks, [block])
  assert.deepEqual(saved.fields, preset.fields)
  const original = campaign(saved)
  const copy = createDraft({ name: preset.name, template: 'copy', copyFrom: original.id }, original)
  assert.deepEqual(copy.draft.crmBlocks, [block])
  assert.equal(changes(preset, saved)[0].title, 'Блоки CRM')
  assert.equal(validate(preset).crmBlocks, undefined)
  assert.throws(() => validate({ ...saved, fields: saved.fields.slice(1) }), /удалённое поле/)
  assert.throws(() => validate({ ...saved, crmBlocks: [block, { ...block, id: preset.fields[1].id }] }), /название блока/)
  assert.throws(() => validate({ ...saved, crmBlocks: [{ ...block, fields: [block.id, block.id] }] }), /повторяется/)
  assert.throws(() => validate({ ...saved, crmBlocks: [{ ...block, fields: preset.fields.map(f => f.id) }] }))
})

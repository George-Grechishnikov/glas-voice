import { test } from 'node:test'
import assert from 'node:assert/strict'
import { agro, campaign, validate } from '../server/domain.ts'
import { readFileSync } from 'node:fs'
import { defaultVoice } from '../shared.ts'
import { createDraft, creationInput, ensureAvailableName, templateCatalog } from '../server/campaign-creation.ts'

test('Каталог шаблонов соответствует черновикам и не содержит текстов баз или инструментов', () => {
  for (const t of templateCatalog()) {
    const c = createDraft(creationInput.parse({ name: t.name, template: t.template }))
    assert.equal(c.version, 0)
    assert.equal(c.dirty, true)
    assert.deepEqual([c.draft.fields.length, c.draft.stages.length, c.draft.rules.length], [t.fields, t.stages, t.rules])
    assert.equal(c.draft.goal, t.goal)
    assert.equal(c.draft.manager, t.manager)
    assert.ok(!('knowledge' in t) && !('tools' in t))
    if (t.template === 'empty') assert.throws(() => validate(c.draft))
    else validate(c.draft)
  }
})

test('Копия берёт выбранную редакцию без переноса идентификатора и публикации', () => {
  const source = campaign(agro())
  source.draft = createDraft({ name: source.config.name, template: 'empty' }).draft
  const base = { name: source.config.name, template: 'copy' as const, copyFrom: source.id }
  const first = createDraft({ ...base, sourceVersion: source.version }, source)
  assert.notEqual(first.id, source.id)
  assert.equal(first.version, 0)
  assert.deepEqual(first.draft, source.config)
  assert.notEqual(first.draft.fields, source.config.fields)
  const draft = createDraft({ ...base, sourceUpdated: source.updated, goal: source.config.goal }, source)
  assert.equal(draft.draft.fields.length, 0)
  assert.equal(draft.draft.goal, source.config.goal)
  assert.equal(source.draft.goal, '')
  assert.throws(() => createDraft({ ...base, sourceUpdated: new Date(0).toISOString() }, source), /изменился/)
  assert.throws(() => createDraft({ ...base, sourceVersion: source.version + 1 }, source), /новая версия/)
  assert.throws(() => createDraft(base))
  assert.throws(() => creationInput.parse({ ...base, name: ' ' }))
})

test('Мастер требует снимок источника и явный выбор базы знаний', () => {
  const source = campaign(agro())
  delete source.draft.phone.voice
  const content = readFileSync(new URL('../tsconfig.json', import.meta.url), 'utf8')
  source.draft.knowledge = [{ id: 'tsconfig', format: 'json', name: 'tsconfig.json', content }]
  const base = { template: 'copy', name: source.config.name, copyFrom: source.id }
  assert.throws(() => creationInput.parse(base))
  assert.throws(() => creationInput.parse({ ...base, sourceUpdated: '' }))
  const input = creationInput.parse({ ...base, sourceUpdated: source.updated })
  const fresh = createDraft(input, source)
  assert.equal(fresh.draft.phone.voice, defaultVoice)
  assert.equal(source.draft.phone.voice, undefined)
  assert.deepEqual(fresh.draft.knowledge, [])
  assert.deepEqual(createDraft({ ...input, includeKnowledge: true }, source).draft.knowledge, source.draft.knowledge)
  assert.throws(() => createDraft(input, { ...source, updated: new Date(0).toISOString() }), /изменился/)
})

test('Два окна не могут выбрать одно имя. Старые безымянные черновики не занимают название', () => {
  const { name } = agro()
  const variant = '  ' + name.toUpperCase() + '  '
  assert.throws(() => ensureAvailableName(name, [{ draft: variant, published: null }]), /занято/)
  assert.throws(() => ensureAvailableName(variant, [{ draft: '', published: name }]), /занято/)
  assert.doesNotThrow(() => ensureAvailableName(name, [{ draft: null, published: null }]))
  assert.doesNotThrow(() => ensureAvailableName('  ', [{ draft: '', published: null }]))
})

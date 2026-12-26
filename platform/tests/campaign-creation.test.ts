import { test } from 'node:test'
import assert from 'node:assert/strict'
import { agro, campaign, validate } from '../server/domain.ts'
import { createDraft, creationInput, templateCatalog } from '../server/campaign-creation.ts'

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

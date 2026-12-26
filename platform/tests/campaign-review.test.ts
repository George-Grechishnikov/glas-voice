import test from 'node:test'
import assert from 'node:assert/strict'
import { agro } from '../server/domain.ts'
import { createDraft, templateCatalog } from '../server/campaign-creation.ts'
import { changes, publicationIssues } from '../src/campaign-review.ts'

test('Публикация ведёт к нужным разделам и не блокирует готовые шаблоны', () => {
  for (const t of templateCatalog()) {
    const { draft } = createDraft({ name: t.name, template: t.template })
    assert.deepEqual(publicationIssues(draft).map(i => i.area), t.template === 'empty' ? ['script','fields','rules'] : [])
  }
  const config = agro()
  config.fields = config.fields.filter(f => f.id !== config.rules[0].field)
  assert.equal(publicationIssues(config)[0]?.area, 'rules')
})

test('Сравнение учитывает порядок полей, изменения при том же количестве и разные порядки ключей JSONB', () => {
  const original = agro()
  const draft = structuredClone(original)
  draft.fields[0] = Object.fromEntries(Object.entries(draft.fields[0]).reverse()) as typeof draft.fields[number]
  assert.deepEqual(changes(original, draft), [])
  draft.fields.reverse()
  draft.fields[0].required = !draft.fields[0].required
  assert.deepEqual(changes(original, draft), [{ title: 'Поля CRM', detail: 'Изменено 1 · Изменён порядок' }])
  draft.rules = []
  assert.equal(changes(original, draft)[1].detail, 'Удалено 1')
})

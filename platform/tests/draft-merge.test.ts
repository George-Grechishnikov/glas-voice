import test from 'node:test'
import assert from 'node:assert/strict'
import { agro } from '../server/domain.ts'
import { reconcileDraft } from '../src/draft-merge.ts'

test('Разные разделы черновика объединяются без потери серверной правки и без изменения оригинала', () => {
  const base = agro()
  const local = { ...base, name: base.name.toUpperCase(), instructions: base.instructions.trimEnd() }
  const server = { ...base, goal: base.goal.toUpperCase() }
  const result = reconcileDraft(base, local, server)
  assert.deepEqual(result.conflicts, [])
  assert.deepEqual(result.merged, { ...local, goal: server.goal })
  assert.deepEqual(base, agro())
})

test('При совпадении двух правок выбор не требуется, при пересечении нужен выбор для каждого поля', () => {
  const base = agro()
  const local = { ...base, manager: base.manager.toUpperCase(), goal: base.goal.toUpperCase() }
  const server = { ...base, manager: base.manager.toLowerCase(), goal: base.goal.toLowerCase() }
  assert.deepEqual(reconcileDraft(base, local, local).conflicts, [])
  assert.deepEqual(reconcileDraft(base, local, server).conflicts.map(c => c.area), ['manager', 'goal'])
  assert.equal(reconcileDraft(base, local, server, { manager: 'local' }).merged, null)
  const choice = reconcileDraft(base, local, server, { manager: 'local', goal: 'server' })
  assert.deepEqual(choice.merged, { ...server, manager: local.manager })
})

test('Зависимые настройки CRM принимаются целиком, порядок ключей JSONB не создаёт конфликт', () => {
  const base = agro()
  const local = { ...base, fields: base.fields.slice(1) }
  const remote = { ...base, rules: base.rules.slice(1) }
  const reordered = Object.fromEntries(Object.entries(base.phone).reverse()) as typeof base.phone
  const server = { ...remote, phone: reordered }
  const result = reconcileDraft(base, local, server)
  assert.deepEqual(result.conflicts.map(c => c.area), ['schema'])
  assert.equal(result.merged, null)
  assert.deepEqual(reconcileDraft(base, local, server, { schema: 'server' }).merged, server)
  assert.deepEqual(reconcileDraft(base, local, server, { schema: 'local' }).merged, local)
})

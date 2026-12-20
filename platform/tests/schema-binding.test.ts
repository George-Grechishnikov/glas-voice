import { test } from 'node:test'
import assert from 'node:assert/strict'
import { isDeepStrictEqual } from 'node:util'
import { readFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import type { Config, Field, Result, State } from '../shared.ts'
import { fieldRole } from '../field-roles.ts'
import { bindFields } from '../server/schema-binding.ts'
import { agro, review, validate } from '../server/domain.ts'
import { decide, verifyResult } from '../server/analysis.ts'
import { styleAvailable } from '../server/dialogue.ts'
import { localReview } from '../server/local-review.ts'

const profile: Config = JSON.parse(readFileSync(new URL('../server/procurement.json', import.meta.url), 'utf8'))
const newId = () => 'field_' + randomUUID().slice(0, 8)

function recreate(config: Config, ids: string[]) {
  const keys = new Map(ids.map(id => [id, newId()]))
  const change = (id: string) => keys.get(id) ?? id
  const fields = config.fields.map(f => ({ ...f, id: change(f.id) }))
  const rules = config.rules.map(r => ({ ...r, field: change(r.field) }))
  return { config: validate({ ...config, fields, rules }), change }
}

test('Пересоздание полей сохраняет назначение и сценарий. Свой сценарий изолирован', () => {
  const { config, change } = recreate(profile, profile.fields.map(f => f.id))
  assert.ok(styleAvailable(config))
  for (const f of profile.fields) {
    const current = config.fields.find(field => field.id === change(f.id))!
    assert.equal(current.role, f.id)
    assert.equal(fieldRole({ ...current, label: f.id }), f.id)
  }
  assert.equal(styleAvailable({ ...config, instructions: agro().instructions }), false)
  const extra: Field = { ...config.fields[0], id: newId(), role: 'custom' }
  assert.ok(styleAvailable(validate({ ...config, fields: [...config.fields, extra] })))
  assert.equal(bindFields(config)?.inputKey('price'), '')
})

test('Конфликт ролей допустим в черновике. При публикации требуется однозначное назначение', () => {
  const template = agro()
  const [crop, volume] = template.fields
  const copy = { ...crop, id: newId() }
  const both = { ...template, fields: [...template.fields, copy] }
  assert.doesNotThrow(() => validate(both, false))
  assert.throws(() => validate(both), /одинаковое назначение/)
  const single = (f: Field) => validate({ ...template, fields: [f], rules: [] })
  assert.throws(() => single({ ...crop, role: 'volume' }), /тип и назначение/)
  const anchor = { ...copy, role: 'item_anchor' }
  assert.throws(() => validate({ ...template, fields: [anchor, volume], rules: [] }), /Культура/)
  const reserved = single({ ...crop, role: 'custom' })
  const bound = bindFields(reserved)!.config
  assert.equal(fieldRole(bound.fields[0]), undefined)
  assert.equal(bindFields(bound), undefined)
  // Incompatible historic ids must not get a second inferred role on projection.
  const legacy = single({ ...volume, id: crop.id })
  assert.equal(fieldRole(bindFields(legacy)!.config.fields[0]), undefined)
})

test('Переход по контакту не завершает карточку без обязательной строки', () => {
  const template = agro()
  const anchor = { ...template.fields[0], id: newId(), role: 'item_anchor', required: true }
  const contact = template.fields.find(f => f.scope === 'contact')!
  const stageId = newId()
  const config = validate({ ...template, fields: [anchor, contact],
    stages: [{ ...template.stages[0], id: stageId }],
    rules: [{ ...template.rules[0], id: newId(), field: contact.id, stageId, action: 'complete' }]
  })
  const decision = decide(config, review(''))
  assert.equal(decision.stageId, stageId)
  assert.equal(decision.action, 'manager_review')
  assert.ok(decision.reason.includes(anchor.label))
})

function renamed(result: Result, change: (id: string) => string) {
  const map = (fields: Result['fields']) => Object.fromEntries(
    Object.entries(fields).map(([id, fact]) => [change(id), fact]))
  return { ...result, fields: map(result.fields), items: result.items.map(item => ({
    ...item, fields: map(item.fields)
  })) }
}

test('Архив · новые ключи сохраняют факты, цитаты, item_id, уточнения и решения', {
  skip: process.env.GLAS_TEST_LOCAL_OFFERS !== '1' && 'Требуется локальный архив'
}, async t => {
  const response = await fetch('http://127.0.0.1:4343/api/state', {
    redirect: 'error', signal: AbortSignal.timeout(6000)
  })
  assert.ok(response.ok)
  const state: State = await response.json()
  const calls = state.calls.filter(c => c.ended && c.status === 'answered' && c.transcript.length)
    .sort((a, b) => b.started.localeCompare(a.started))
  const original = structuredClone(calls)
  const variants = [['culture'], ['volume'], ['price'], profile.fields.map(f => f.id)]
    .map(ids => recreate(profile, ids))
  let rows = 0, quotes = 0, held = 0, laterRows = 0
  for (const call of calls) {
    const base = localReview(profile, call)
    if (base.result.action === 'manager_review') held++
    rows += base.result.items.length
    const checked = verifyResult(profile, call, base.result)
    const groups = [base.result.fields, ...base.result.items.map(item => item.fields)]
    for (const row of groups) for (const fact of Object.values(row)) {
      if (fact.value == null) continue
      assert.ok(fact.quote && call.transcript.some(line =>
        line.speaker === 'user' && line.ms === fact.ms && line.text.includes(fact.quote!)))
      quotes++
    }
    for (const { config, change } of variants) {
      const copy = { ...call, schema: { fields: config.fields, stages: config.stages, timezone: config.phone.timezone } }
      const next = localReview(config, copy)
      assert.ok(isDeepStrictEqual(next.result, renamed(base.result, change)), 'Изменилось решение или значение')
      assert.ok(isDeepStrictEqual(next.analysis, { ...base.analysis,
        mentions: base.analysis.mentions.map(m => ({ ...m, field: change(m.field) }))
      }), 'Изменились ссылки на реплики')
      assert.ok(isDeepStrictEqual(verifyResult(config, copy, next.result), renamed(checked, change)),
        'Повторная проверка не совпадает с исходной')
      const names = next.result.items.map(row => row.fields[change('culture')]?.value)
      const later = names.find((name, i) => i > 0 && name != null && name !== names[0])
      if (later && next.result.refusal === 'active' && !next.result.conversationDeclined) {
        const stage = { ...config.stages[0], id: newId() }
        const rule = { ...config.rules[0], id: newId(), field: change('culture'), value: String(later),
          stageId: stage.id, op: 'eq' as const }
        const decision = decide({ ...config, stages: [...config.stages, stage], rules: [rule] }, next.result)
        assert.equal(decision.stageId, stage.id)
        laterRows++
      }
    }
  }
  assert.ok(isDeepStrictEqual(calls, original))
  assert.ok(calls.length > 0 && rows > 0 && quotes > 0 && laterRows > 0)
  t.diagnostic('Разговоров ' + calls.length + ', позиций ' + rows + ', фактов с источником ' + quotes +
    ', на проверку ' + held + ', проверок правила по последующим строкам ' + laterRows)
})

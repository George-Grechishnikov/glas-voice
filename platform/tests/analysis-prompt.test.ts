import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { isDeepStrictEqual } from 'node:util'
import { fieldRole } from '../field-roles.ts'
import type { Config, Field, State } from '../shared.ts'
import { openAIAnalysisRequest } from '../server/analysis.ts'
import { schema } from '../server/analysis-extraction.ts'
import { toolEvidenceKeys, visibleTools } from '../server/analysis-field.ts'
import { analysisPlan } from '../server/analysis-prompt.ts'
import { norm } from '../server/analysis-language.ts'
import { commercialField } from '../server/commercial.ts'
import { yandexAnalysisRequest } from '../server/yandex-analysis.ts'

const original: Config = JSON.parse(readFileSync(new URL('../server/procurement.json', import.meta.url), 'utf8'))
// Change the column identifiers only. No test offers or sample values.
const renamed = original.fields.map(f => ({ ...f, role: fieldRole(f), id: f.id.toUpperCase() }))
const contacts = original.fields.filter(f => f.scope === 'contact')

function checkEnums(format: object, fields: Field[], expected: number) {
  const shape = JSON.parse(JSON.stringify(format)).properties
  const targets = shape.facts ? [shape.facts.items] :
    [shape.review.items, shape.fields.items, shape.items.items.properties.fields.items]
  assert.equal(targets.length, expected)
  for (const target of targets) assert.deepEqual(target.properties.field.enum, fields.map(f => f.id))
}

test('Схема разбора · реальные id для обеих областей, изоляция кампаний и защита ролей', () => {
  const before = structuredClone(original)
  const cfg = { ...original, fields: renamed }
  const plan = analysisPlan(cfg, schema)
  const simple = analysisPlan({ ...original, fields: contacts }, schema)
  checkEnums(plan.schema, renamed, 3)
  checkEnums(simple.schema, contacts, 3)
  assert.ok(!simple.guidance.includes('тонну') && !simple.guidance.includes('НДС'))
  assert.ok(plan.guidance.includes('тонну') && plan.fields.some(f => f.role === 'culture' && 'anchor' in f))
  assert.ok(isDeepStrictEqual(original, before))
  assert.ok(!JSON.stringify(schema).includes(JSON.stringify(renamed.map(f => f.id))))

  // A descriptive caption is not needed to protect a deliberately renamed
  // column. Include overlapping labels from the real campaign as well.
  const protectedFields = renamed.filter(f => f.role && commercialField(f.role))
  const names = new Set(protectedFields.flatMap(f => [norm(f.id), norm(f.label)]))
  const keys = toolEvidenceKeys(cfg)
  assert.ok(protectedFields.length && keys.size)
  assert.ok([...names].every(key => !keys.has(key)))
  const ordinary = renamed.find(f => f.role === 'culture')
  assert.ok(ordinary && keys.has(norm(ordinary.id)))
  const anchor = { ...ordinary, role: 'item_anchor' }
  const generic = analysisPlan({ ...cfg, fields: [anchor, ...contacts] }, schema)
  assert.ok(generic.fields.some(f => f.id === anchor.id && 'anchor' in f && f.anchor))
  assert.doesNotMatch(generic.guidance, /культур|тонну|пшениц|delivered_price|buyer_quote_request/iu)
  checkEnums(generic.schema, [anchor, ...contacts], 3)
  for (const field of protectedFields) {
    const overlap = { ...ordinary, label: field.label }
    const selected = toolEvidenceKeys({ ...cfg, fields: [field, overlap] })
    assert.ok(!selected.has(norm(field.label)) && !selected.has(norm(field.id)))
  }
})

if (process.env.GLAS_TEST_LOCAL_OFFERS === '1') test('Архив · оба облачных формата без обращения к поставщикам', async t => {
  const res = await fetch('http://127.0.0.1:4343/api/state', { redirect: 'error', signal: AbortSignal.timeout(6000) })
  assert.ok(res.ok)
  const state: State = await res.json()
  let checked = 0
  for (const call of state.calls) {
    const question = call.transcript.find(l => l.speaker === 'assistant' && l.source !== 'local' &&
      l.text.endsWith('?') && l.text.length <= 160 && !/\d/u.test(l.text))?.text
    if (!question || !call.ended || call.status !== 'answered') continue
    const saved = structuredClone(call)
    // An editable question is campaign data. Never copy it into system text.
    const fields: Field[] = contacts.map(f => ({ ...f, role: 'custom', question }))
    const cfg = { ...original, fields }
    const open = openAIAnalysisRequest(cfg, call), ya = yandexAnalysisRequest(cfg, call)
    checkEnums(open.schema, fields, 3)
    checkEnums(ya.schema, fields, 1)
    for (const system of [open.instructions, ya.system]) {
      assert.ok(!system.includes(question))
      assert.doesNotMatch(system, /культур|тонну|пшениц|delivered_price|buyer_quote_request/iu)
    }
    const a = JSON.parse(open.input), y = JSON.parse(ya.input)
    assert.deepEqual(Object.keys(y), ['fields', 'stages', 'transcript'])
    assert.ok(isDeepStrictEqual(a.tools, visibleTools(cfg, call)))
    for (const wire of [a, y]) {
      assert.ok(wire.fields.length && wire.fields.every((f: Field) => f.question === question))
      assert.ok(!wire.phone && !wire.tools?.some((tool: object) => 'args' in tool))
      for (const line of wire.transcripts ?? wire.transcript) {
        const original = call.transcript[line.line]
        assert.ok(original && original.source !== 'local' && line.speaker === original.speaker)
      }
    }
    assert.ok(isDeepStrictEqual(call, saved))
    checked++
  }
  assert.ok(checked)
  t.diagnostic('Локально проверено пар запросов ' + checked)
})

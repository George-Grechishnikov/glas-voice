import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { isDeepStrictEqual } from 'node:util'
import { parse } from 'csv-parse/sync'
import { fieldRole } from '../field-roles.ts'
import { agro } from '../server/domain.ts'
import type { Call, Campaign, Field, State } from '../shared.ts'
import { cardsFor } from '../src/activity.ts'
import { indicators, isPrice, positionTitle } from '../src/position-data.ts'
import { columnKey, tableFields } from '../src/position-fields.ts'
import { serializeCards } from '../src/position-export.ts'

test('Одинаковые назначения совмещаются, произвольные поля с прежним ID сохраняются отдельно', () => {
  const { fields } = agro()
  const price = fields.find(f => f.id === 'price')!
  const bound = { ...price, id: randomUUID(), role: 'price' }
  const custom = { ...price, role: 'custom' }
  assert.equal(columnKey(bound), columnKey(price))
  assert.notEqual(columnKey(custom), columnKey(price))
  assert.ok(isPrice(bound))
  assert.ok(!isPrice(custom))
})

// Only change schema keys in a detached copy. Values, evidence and links
// between items and observations are copied directly from the recording.
function recreateFields(original: Call, fields: Field[]) {
  const call = structuredClone(original)
  const replacements = new Map<string, string>()
  const schema = fields.map(field => {
    const role = fieldRole(field)
    if (!role) return field
    const id = 'field_' + randomUUID().replaceAll('-', '')
    replacements.set(field.id, id)
    return { ...field, role, id }
  })
  const key = (id: string) => replacements.get(id) ?? id
  for (const row of [call.result!, ...call.result!.items]) {
    row.fields = Object.fromEntries(Object.entries(row.fields).map(([id, value]) => [key(id), value]))
  }
  for (const mention of call.analysis?.mentions ?? []) mention.field = key(mention.field)
  call.schema = { ...original.schema!, fields: schema }
  return { call, schema, key }
}

function csv(call: Call, campaign: Campaign, fields: Field[]) {
  const cards = cardsFor([], [call])
  const current = { ...campaign, config: { ...campaign.config, fields } }
  const output = serializeCards(cards, current, 'csv')
  return parse(output, { delimiter: ';', bom: true }) as string[][]
}

test('Архив · после пересоздания полей сохраняются единицы, источники и история выгрузки', {
  skip: process.env.GLAS_TEST_POSITIONS !== '1' && 'Требуется локальный архив'
}, async t => {
  const res = await fetch('http://127.0.0.1:4343/api/state', { redirect: 'error', signal: AbortSignal.timeout(6000) })
  assert.ok(res.ok)
  const state: State = await res.json()
  let items = 0, prices = 0, sources = 0
  for (const original of state.calls) {
    if (original.source !== 'platform' || !original.contactId || !original.result?.items.length || !original.schema) continue
    const campaign = state.campaigns.find(c => c.id === original.campaignId)
    if (!campaign) continue
    const before = JSON.stringify(original)
    const fields = original.schema.fields
    const { call, schema, key } = recreateFields(original, fields)
    const cards = cardsFor([], [call])
    assert.equal(tableFields(fields, cards).length, fields.length)
    const [json] = JSON.parse(serializeCards(cards, campaign, 'json')).records
    assert.ok(isDeepStrictEqual(json.result, call.result))
    assert.ok(isDeepStrictEqual(json.schema, call.schema))

    // Both directions: a new schema on an old campaign, and old results
    // viewed after the operator has recreated the campaign's fields.
    const baseline = csv(original, campaign, fields)
    const renamed = csv(call, campaign, fields)
    assert.ok(isDeepStrictEqual(csv(original, campaign, schema), baseline))
    const lastField = baseline[0].indexOf('Черновики')
    assert.ok(lastField > 0)
    assert.equal(renamed.length, baseline.length)
    assert.ok(renamed.every((row, i) => isDeepStrictEqual(row.slice(0, lastField), baseline[i].slice(0, lastField))))
    for (const [i, oldItem] of original.result.items.entries()) {
      const item = call.result!.items[i]
      assert.ok(positionTitle(oldItem, fields) === positionTitle(item, schema))
      const previous = indicators(original.result, original, oldItem, fields)
      const rows = indicators(call.result, call, item, schema)
      assert.equal(rows.length, previous.length)
      for (const old of previous) {
        const row = rows.find(v => v.id === key(old.id))
        assert.ok(row && row.text === old.text && row.kind === old.kind && row.note === old.note)
        assert.ok(isDeepStrictEqual(row.clips, old.clips))
        const value = item.fields[row.id]
        if (value?.value == null || !row.field) continue
        const linked = (r: { id: string, itemId: string }) => r.id === row.id && r.itemId === item.itemId
        assert.equal(json.sources.filter(linked).length, 1)
        sources++
        if (isPrice(row.field)) {
          assert.equal(json.prices.filter(linked).length, 1)
          assert.ok(row.text.endsWith('₽/т'))
          prices++
        }
      }
      items++
    }
    assert.ok(before === JSON.stringify(original))
  }
  assert.ok(items && prices && sources)
  t.diagnostic('Позиций ' + items + ', цен ' + prices + ', источников ' + sources)
})

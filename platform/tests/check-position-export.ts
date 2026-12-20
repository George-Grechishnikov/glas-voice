import assert from 'node:assert/strict'
import { parse } from 'csv-parse/sync'
import { fieldRole } from '../field-roles.ts'
import type { Call, Campaign, Fact, Field, Result } from '../shared.ts'
import { cardsFor } from '../src/activity.ts'
import { filterCalls } from '../src/journal/presentation.ts'
import { managerSummary } from '../src/offer-summary.ts'
import { isPrice } from '../src/position-data.ts'
import { serializeCards } from '../src/position-export.ts'
import { columnKey, itemFact, tableFields } from '../src/position-fields.ts'

type ExportField = { id: string, itemId: string, value?: Fact['value'] }

// Exercise the real call as well as removal of each required source. A
// stale acceptance flag alone must never suffice to publish an amount.
function checkManagerSummary(result: Result, schema: Field[]) {
  const message = managerSummary(result, schema)
  const accepted = result.items.filter(item => result.acceptance?.terms.includes(item.itemId))
  if (!accepted.length || result.refusal !== 'active' || result.conversationDeclined) {
    assert.equal(message, '')
    return
  }
  assert.equal(managerSummary({ ...result, acceptance: undefined }, schema), '')
  assert.doesNotMatch(message, /https?:|sip:|@|\d{10}|[+][78]|[«»"]/iu)
  const lines = message.split('\n').filter(line => line.includes('₽/т'))
  assert.equal(lines.length, accepted.length)
  for (const [index, item] of accepted.entries()) {
    const [, weight, price, tax] = lines[index].split(' · ')
    assert.equal(weight.replace(/\s+/gu, '').replace(',', '.'), String(itemFact(item, schema, 'volume')?.value) + 'т')
    assert.equal(price.replace(/\s+/gu, '').replace(',', '.'), String(itemFact(item, schema, 'price')?.value) + '₽/т')
    assert.match(tax, /^(без НДС|НДС( \d+(,\d+)?%)? (не )?включён)$/u)
    for (const role of ['culture', 'price', 'volume', 'vat']) {
      const field = schema.find(f => f.scope === 'item' && fieldRole(f) === role)
      assert.ok(field)
      const fields = { ...item.fields }
      delete fields[field.id]
      assert.equal(managerSummary({ ...result, items: [{ ...item, fields }] }, schema), '')
    }
  }
}

// Verify the actual in-memory extraction, including provisional fields
// which have never been written back to the historical CRM record.
export function checkPositionExport(campaign: Campaign, call: Call) {
  const result = call.result
  if (!result?.items.length) return
  const before = JSON.stringify(call)
  const cards = cardsFor([], [call])
  const [record] = JSON.parse(serializeCards(cards, campaign, 'json')).records
  const [header, ...rows]: string[][] = parse(serializeCards(cards, campaign, 'csv'), { delimiter: ';', bom: true })
  assert.deepEqual(record.result, JSON.parse(JSON.stringify(result)))
  assert.equal(rows.length, result.items.length)
  const schema = call.schema?.fields ?? campaign.config.fields
  checkManagerSummary(result, schema)
  const columns = tableFields(campaign.config.fields, cards)
  for (const [i, item] of result.items.entries()) {
    const row = rows[i]
    assert.equal(row[header.indexOf('ID позиции')], item.itemId)
    for (const field of schema) {
      if (field.scope !== 'item' || (!isPrice(field) && fieldRole(field) !== 'vat')) continue
      const fact = item.fields[field.id]
      const belongs = (v: ExportField) => v.itemId === item.itemId && v.id === field.id
      const price: ExportField | undefined = record.prices.find(belongs)
      const column = columns.find(c => columnKey(c) === columnKey(field))
      assert.ok(column)
      const value = row[header.indexOf(column.label)]
      const provisional = fact?.audio?.method === 'gap' || fact?.audio?.clarification === 'split'
      if (provisional || fact?.value == null) {
        assert.equal(price, undefined)
        assert.equal(value, '')
        if (provisional) {
          assert.equal(fact.value, null)
          assert.ok(fact.draftRubles && fact.draftRubles > 0)
          const written = record.result.items[i].fields[field.id]
          assert.equal(written.value, null)
          assert.equal(written.draftRubles, fact.draftRubles)
          const draft = record.unconfirmed.find(belongs)
          assert.ok(draft?.clips.some((q: { ms: number }) => q.ms === fact.ms))
          assert.ok(draft.text.replace(/\s+/gu, '').includes(String(fact.draftRubles)))
          assert.match(row[header.indexOf('Черновики')], /сверить/iu)
        }
        continue
      }
      assert.equal(value, String(fact.value))
      if (isPrice(field)) {
        assert.equal(price?.value, fact.value)
        const query = fact.value.toLocaleString('ru-RU')
        assert.equal(filterCalls([call], campaign.config.phone.timezone, query, false).length, 1)
      }
    }
  }
  assert.equal(JSON.stringify(call), before)
}

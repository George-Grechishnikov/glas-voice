import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { parse } from 'csv-parse/sync'
import { provisionalFact, type Item, type State } from '../shared.ts'
import { cardsFor, stageId } from '../src/activity.ts'
import { conditionProblem, fieldProblem, filterCards, filterCount, initialFilters, isProduct, productGroups, type Condition } from '../src/crm-filters.ts'
import { dayInZone, normalize, recentDates } from '../src/filter-utils.ts'
import { agro } from '../server/domain.ts'
import { columnKey, itemFact } from '../src/position-fields.ts'
import { positionTitle } from '../src/position-data.ts'
import { serializeCards, serializeTable } from '../src/position-export.ts'

test('Даты CRM считаются в календаре кампании, включая обе границы', () => {
  const zone = 'Europe/Moscow'
  const midnight = Date.parse('2026-12-31T21:00:00Z')
  assert.equal(dayInZone(zone)(midnight - 1), '2026-12-31')
  assert.deepEqual(recentDates(zone, 1, midnight), { from: '2027-01-01', to: '2027-01-01' })
  assert.deepEqual(recentDates(zone, 7, midnight), { from: '2026-12-26', to: '2027-01-01' })
  assert.equal(dayInZone(zone)(NaN), '')
})

test('Фильтры распознают десятичную запятую и пробелы, ошибки не расширяют выборку', () => {
  const range: Condition = { field: '', mode: 'range', value: '0', upper: '1 000,5' }
  assert.equal(conditionProblem(range), '')
  assert.ok(conditionProblem({ ...range, value: range.upper, upper: range.value }))
  assert.ok(conditionProblem({ ...range, value: '1,2,3' }))
  assert.ok(conditionProblem({ ...range, value: 'Infinity' }))
  assert.equal(filterCount({ ...initialFilters, from: '2026-12-31', to: '2027-01-01', conditions: [range] }), 2)
  assert.equal(normalize(' Ё '), 'е')
  assert.equal(normalize('1 000'), normalize(1000))
})

test('Смена типа, удаление поля и недопустимые значения не ослабляют фильтр', () => {
  const fields = agro().fields
  const price = fields.find(f => f.id === 'price')!
  const date = fields.find(f => f.type === 'date')!
  const range: Condition = { field: columnKey(price), mode: 'range', value: '', upper: '' }
  assert.equal(fieldProblem(range, price), '')
  assert.ok(fieldProblem(range))
  assert.ok(fieldProblem(range, date))
  assert.ok(fieldProblem({ ...range, value: '1 2' }, price))
  assert.ok(fieldProblem({ ...range, mode: 'saved', value: '1' }, price))
  assert.ok(fieldProblem({ ...range, mode: 'equals', value: '2026-02-30' }, date))
  const product = fields.find(isProduct)!
  const byTitle: Condition = { ...range, field: columnKey(product), mode: 'product', value: product.label }
  assert.equal(fieldProblem(byTitle, product), '')
  assert.ok(fieldProblem(byTitle, price))
  assert.ok(fieldProblem({ ...byTitle, value: '' }, product))
  const options = fields.map(f => f.label)
  const choice: Condition = { ...range, mode: 'equals', value: options[0] }
  assert.equal(fieldProblem(choice, { ...price, type: 'enum', options }), '')
  assert.ok(fieldProblem(choice, { ...price, type: 'enum', options: options.slice(1) }))
})

// Optional, read-only. Pass a private /api/state snapshot, never commit it.
const snapshot = process.env.GLAS_CRM_STATE
test('Архив · выборка на одной позиции, заявленные цены, экспорт и сохранность оригинала', {
  skip: !snapshot && 'Для интеграционной проверки нужен GLAS_CRM_STATE'
}, async t => {
  const state: State = JSON.parse(await readFile(snapshot!, 'utf8'))
  let total = 0, splits = 0, comparisons = 0
  const before = JSON.stringify(state)
  for (const campaign of state.campaigns) {
    const all = cardsFor(state.contacts.filter(c => c.campaignId === campaign.id),
      state.calls.filter(c => c.campaignId === campaign.id))
    total += all.length
    for (const sort of ['priceLow', 'priceHigh'] as const) {
      const ordered = filterCards(all, campaign, { ...initialFilters, sort })
      const ranks = ordered.map(card => {
        const schema = card.call?.schema?.fields ?? campaign.config.fields
        const positions = card.result?.items ?? []
        const values = positions.map(item => {
          const fact = itemFact(item, schema, 'price')
          return fact && typeof fact.value === 'number' && fact.value > 0 && !provisionalFact(fact)
            ? fact.value * (sort === 'priceHigh' ? -1 : 1) : Infinity
        })
        assert.deepEqual(values, values.toSorted((a, b) => a - b))
        return values[0] ?? Infinity
      })
      assert.deepEqual(ranks, ranks.toSorted((a, b) => a - b))
      const [header, ...rows]: string[][] = parse(serializeCards(ordered, campaign, 'csv'), { delimiter: ';', bom: true })
      assert.equal(new Set(header).size, header.length)
      const ids = ordered.flatMap(c => c.result?.items.map(i => i.itemId) ?? [])
      assert.deepEqual(rows.map(row => row[header.indexOf('ID позиции')]).filter(Boolean), ids)
    }
    const fields = campaign.config.fields.filter(f => f.scope === 'item')
    if (fields.length > 1) {
      const columns = fields.map(f => ({ ...f, label: 'Контакт' }))
      const [header]: string[][] = parse(serializeTable(all, campaign, columns), { delimiter: ';', bom: true })
      assert.equal(new Set(header).size, header.length)
    }
    const day = dayInZone(campaign.config.phone.timezone)
    const byDate = filterCards(all, campaign, { ...initialFilters, sort: 'earliest' })
    const times = byDate.map(c => Date.parse(c.attempt?.started ?? c.call?.started ?? '')).filter(Number.isFinite)
    assert.deepEqual(times, times.toSorted((a, b) => a - b))
    for (const card of all) {
      const { result, call, attempt, contact } = card
      const date = day(Date.parse(attempt?.started ?? call?.started ?? ''))
      const stage = campaign.config.stages.find(s => s.id === stageId(contact, result))?.id ?? ':missing'
      const status = contact?.status ?? attempt?.status ?? call?.status ?? ''
      const selected = filterCards([card], campaign, { ...initialFilters, stage, status, from: date, to: date })
      assert.ok(selected.length === 1 && selected[0] === card)
      if (!result || result.items.length < 2) continue
      const schema = call?.schema?.fields ?? campaign.config.fields
      for (const field of schema.filter(f => f.scope === 'item' && f.type === 'number')) {
        for (const item of result.items) {
          const fact = item.fields[field.id]
          if (!fact || typeof fact.value !== 'number' || provisionalFact(fact)) continue
          const value = String(fact.value)
          const range: Condition = { mode: 'range', field: columnKey(field), value, upper: value }
          const filtered = filterCards([card], campaign, { ...initialFilters, conditions: [range] })
          const expected: Item[] = result.items.filter(i => i.fields[field.id]?.value === fact.value && !provisionalFact(i.fields[field.id]))
          const ids: string[] = expected.map(i => i.itemId)
          assert.deepEqual(filtered[0]?.result?.items.map(i => i.itemId), ids)
          if (expected.length === result.items.length) continue
          splits++
          assert.ok(filtered[0].originalResult === result && filtered[0].call === call)
          const [columns, ...compact]: string[][] = parse(serializeTable(filtered, campaign, [field]), { delimiter: ';', bom: true })
          const copied = filtered.map(card => ({ ...card, result: structuredClone(card.result) }))
          assert.equal(serializeTable(copied, campaign, [field]), serializeTable(filtered, campaign, [field]))
          assert.equal(columns.length, 3)
          assert.equal(columns[2], field.label)
          assert.deepEqual(compact.map(row => row.slice(1)), expected.map((i): string[] => [String(result.items.indexOf(i) + 1), value]))
          const [record] = JSON.parse(serializeCards(filtered, campaign, 'json')).records
          assert.deepEqual(record.result.items.map((i: { itemId: string }) => i.itemId), ids)
          for (const row of [...record.mentions, ...record.prices, ...record.sources, ...record.amounts, ...record.unconfirmed]) {
            assert.ok(row.itemId == null || ids.includes(row.itemId))
          }
          assert.ok(record.result.acceptance?.terms.every((id: string) => ids.includes(id)) ?? true)
          const [header, ...csv]: string[][] = parse(serializeCards(filtered, campaign, 'csv'), { delimiter: ';', bom: true })
          assert.deepEqual(csv.map(row => row[header.indexOf('ID позиции')]), ids)
          for (const second of schema.filter(f => f.scope === 'item' && f.type === 'number')) {
            if (field === second) continue
            for (const other of result.items) {
              const amount = other.fields[second.id]?.value
              if (typeof amount !== 'number' || expected.some(i => i.fields[second.id]?.value === amount)) continue
              const secondRange: Condition = { ...range, field: columnKey(second), value: String(amount), upper: String(amount) }
              assert.equal(filterCards([card], campaign, { ...initialFilters, conditions: [range, secondRange] }).length, 0)
              comparisons++
            }
          }
        }
      }
    }
  }
  assert.ok(total > 0 && splits > 0, 'Нужны реальные многопозиционные карточки с разными числовыми значениями')
  assert.ok(JSON.stringify(state) === before)
  t.diagnostic('Карточек ' + total + ', частичных выгрузок ' + splits + ', исключённых пересечений ' + comparisons)
})

test('Архив · группы видимых названий и поиск цены в пределах одной позиции', {
  skip: !snapshot && 'Для интеграционной проверки нужен GLAS_CRM_STATE'
}, async t => {
  const state: State = JSON.parse(await readFile(snapshot!, 'utf8'))
  let groups = 0, checked = 0
  for (const campaign of state.campaigns) {
    const all = cardsFor(state.contacts.filter(c => c.campaignId === campaign.id),
      state.calls.filter(c => c.campaignId === campaign.id))
    for (const field of campaign.config.fields.filter(isProduct)) {
      const catalogue = productGroups(all, campaign, field)
      for (const group of catalogue) {
        const product: Condition = { field: columnKey(field), mode: 'product', value: group.title, upper: '' }
        const filtered = filterCards(all, campaign, { ...initialFilters, conditions: [product] })
        assert.equal(filtered.flatMap(card => card.result?.items ?? []).length, group.count)
        groups++
      }
    }
    for (const card of all) {
      const schema = card.call?.schema?.fields ?? campaign.config.fields
      const items = card.result?.items ?? []
      for (const item of items) {
        const title = positionTitle(item, schema)
        const price = itemFact(item, schema, 'price')
        if (!title || !price || typeof price.value !== 'number' || provisionalFact(price)) continue
        const query = title + ' цена ' + price.value.toLocaleString('ru-RU')
        const matches = filterCards([card], campaign, { ...initialFilters, query })
          .flatMap(card => card.result?.items ?? [])
        assert.ok(matches.includes(item))
        for (const other of matches) {
          assert.equal(positionTitle(other, schema), title)
          assert.equal(itemFact(other, schema, 'price')?.value, price.value)
        }
        checked++
      }
    }
  }
  assert.ok(groups && checked)
  t.diagnostic('Товарных групп ' + groups + ', проверенных ставок ' + checked)
})

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { initialFilters } from '../src/crm-filters.ts'
import { applyFilter, filterStorageKey, parseFilters, saveFilter } from '../src/saved-filters.ts'

test('Пользовательский фильтр хранит условия отдельно от поиска и других кампаний', () => {
  const first = saveFilter([], 'Этап', { ...initialFilters, query: 'поиск', stage: ':missing' })
  assert.ok(!JSON.stringify(first).includes('поиск'))
  assert.notEqual(filterStorageKey('a'), filterStorageKey('b'))
  const replaced = saveFilter(first, '  этап ', { ...initialFilters, outcome: 'planned' })
  assert.equal(replaced.length, 1)
  assert.equal(replaced[0].filters.outcome, 'planned')
  assert.deepEqual(parseFilters(JSON.stringify([{ name: 'x', filters: {} }, ...replaced])), replaced)
})
test('Быстрый период сдвигается в часовом поясе кампании, ручной диапазон сохраняется', () => {
  const values = { ...initialFilters, from: '2026-01-01', to: '2026-01-07' }
  const [fixed] = saveFilter([], 'Архив', values)
  const [recent] = saveFilter([], 'Неделя', { ...values, recent: 7 })
  const now = Date.parse('2026-12-31T21:00:00Z')
  const zone = 'Europe/Moscow'
  assert.deepEqual(applyFilter(fixed, zone, now), values)
  assert.equal(applyFilter(recent, zone, now).from, '2026-12-26')
  assert.equal(applyFilter(recent, zone, now).to, '2027-01-01')
})

test('Неизвестное условие из другой версии не превращается в более широкую выборку', () => {
  const [entry] = saveFilter([], 'Сортировка', { ...initialFilters, sort: 'priceHigh' })
  const stale = { ...entry, filters: { ...entry.filters, query: 'поиск' } }
  const clause = { field: 'price', mode: 'saved', value: '', upper: '', unsupported: true }
  const incompatible = { ...entry, filters: { ...entry.filters, conditions: [clause] } }
  assert.deepEqual(parseFilters(JSON.stringify([stale, entry, incompatible])), [entry])
})

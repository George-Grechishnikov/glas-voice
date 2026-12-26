import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { provisionalFact, type State } from '../shared.ts'
import { cardsFor } from '../src/activity.ts'
import { filterCards, initialFilters, numberValue } from '../src/crm-filters.ts'
import { columnKey } from '../src/position-fields.ts'
import { matchesReview, reviewEntry } from '../src/review-model.ts'
import { availablePositions, changeSelection, limit, selectedPosition, type Selection } from '../src/shortlist.ts'
import { campaignFromHash, reviewHash, reviewRoute, workspaceHash } from '../src/workspace-link.ts'

test('Ссылка на раздел не открывает карточку, ссылка на контакт не подменяет кампанию', () => {
  // Only URL grammar is tested here. Actual campaign and card keys are checked below.
  const id = 'a-b'
  for (const section of [undefined, 'board', 'tasks', 'table', 'review', 'refusals']) {
    const hash = workspaceHash('results', section, id)
    assert.equal(campaignFromHash(hash), id)
    assert.equal(reviewRoute(hash), undefined)
  }
  assert.equal(campaignFromHash('#results/review/' + id), id)
  assert.equal(campaignFromHash('#results/review/c'), undefined)
  for (const hash of ['#results/task/' + id, '#phone/contacts/' + id, '#history/' + id,
    '#results/review/c/' + id + '/card/', '#results/review/c/' + id + '/card/other-' + id]) {
    assert.equal(reviewRoute(hash), undefined)
    assert.equal(campaignFromHash(hash), undefined)
  }
})

test('Без карточек нет предложений для сравнения', () => {
  assert.deepEqual(availablePositions([], []), [])
})

// Read only private snapshots supplied by the local test runner. Nothing
// from the recordings or their transcripts is printed in the diagnostics.
async function campaigns(path: string) {
  const state: State = JSON.parse(await readFile(path, 'utf8'))
  return state.campaigns.map(campaign => ({
    campaign,
    cards: cardsFor(state.contacts.filter(p => p.campaignId === campaign.id),
      state.calls.filter(c => c.campaignId === campaign.id))
  }))
}

for (const name of ['GLAS_CRM_STATE', 'GLAS_JOURNAL_SNAPSHOT']) {
  const path = process.env[name]
  const skip = !path && 'Нужен локальный снимок ' + name

  test(name + ' · одна карточка в одной группе проверки, спорные данные имеют приоритет', { skip }, async t => {
    let entries = 0, mixed = 0
    for (const { campaign, cards } of await campaigns(path!)) {
      const terms = filterCards(cards, campaign, { ...initialFilters, outcome: 'terms' })
      const incomplete = filterCards(cards, campaign, { ...initialFilters, outcome: 'review' })
      for (const card of cards.filter(c => !!c.result)) {
        const entry = reviewEntry(card, campaign.config.fields)
        assert.equal(incomplete.some(c => c.key === card.key), Boolean(entry.checks.length || entry.gaps.length))
        assert.equal(terms.some(c => c.key === card.key),
          card.result!.items.some(it => card.result!.acceptance?.terms.includes(it.itemId)))
        const modes = (['check', 'missing', 'other'] as const).filter(mode => matchesReview(entry, mode))
        assert.ok(matchesReview(entry, 'all'))
        assert.deepEqual(modes, [entry.checks.length ? 'check' : entry.gaps.length ? 'missing' : 'other'])
        if (entry.checks.length && entry.gaps.length) mixed++
        assert.equal(entry.checks.length, new Set(entry.checks).size)
        assert.equal(entry.gaps.length, new Set(entry.gaps).size)
        assert.equal(entry.products.length, card.result?.items.length ?? 0)
        assert.ok(entry.groups.filter(group => !group.item).length <= 1)
        for (const group of entry.groups) {
          const scope = group.item ? 'item' : 'contact'
          assert.ok(group.rows.every(row => !row.field || row.field.scope === scope))
          for (const row of group.missing) {
            assert.ok(row.kind === 'empty' && !row.clips.length)
            assert.ok(entry.gaps.includes(row.label) && !group.disputed.includes(row))
          }
          for (const row of group.disputed) {
            assert.ok(row.kind !== 'empty' || row.clips.length)
            assert.ok(entry.checks.includes(row.label))
          }
          for (const row of group.rows) {
            if (row.kind === 'check' || row.basis === 'unclear') assert.ok(group.disputed.includes(row))
            if (row.kind === 'empty' && row.field?.required) assert.ok(group.missing.includes(row) || group.disputed.includes(row))
          }
        }
        const hash = reviewHash(campaign.id, card.key)
        assert.equal(campaignFromHash(hash), campaign.id)
        assert.deepEqual(reviewRoute(hash), { campaignId: campaign.id, key: card.key })
        assert.equal(reviewRoute(hash + '/extra'), undefined)
        entries++
      }
    }
    assert.ok(entries > 0)
    t.diagnostic('Карточек ' + entries + ', со спорными и пропущенными данными одновременно ' + mixed)
  })

  test(name + ' · фильтр сохраняет номера, доказательства и выбранные позиции вне выдачи', { skip }, async t => {
    let narrowed = 0
    for (const { campaign, cards } of await campaigns(path!)) {
      const before = JSON.stringify(cards)
      for (const card of cards) {
        const items = card.result?.items ?? []
        if (items.length < 2) continue
        const fields = card.call?.schema?.fields ?? campaign.config.fields
        const original = reviewEntry(card, campaign.config.fields)
        for (const field of fields.filter(f => f.scope === 'item' && f.type === 'number')) {
          for (const item of items) {
            const fact = item.fields[field.id]
            if (!fact || typeof fact.value !== 'number' || provisionalFact(fact)) continue
            const value = String(fact.value)
            const [filtered] = filterCards([card], campaign, { ...initialFilters,
              conditions: [{ mode: 'range', field: columnKey(field), value, upper: value }] })
            assert.ok(filtered?.result?.items.includes(item))
            if (!filtered.originalResult) continue
            const shown = filtered.result!.items
            const absent = items.find(i => !shown.includes(i))
            assert.ok(absent)
            const entry = reviewEntry(filtered, campaign.config.fields)
            const expected = original.groups.filter(g => !g.item || shown.includes(g.item))
            assert.ok(JSON.stringify(entry.groups) === JSON.stringify(expected))
            const refs = [item, absent].map(i => ({ key: card.key, itemId: i.itemId }))
            assert.deepEqual(availablePositions(refs, cards), refs)
            assert.deepEqual(availablePositions(refs, [filtered]), [refs[0]])
            assert.ok(!selectedPosition(refs[0], refs[1]))
            assert.deepEqual(changeSelection(refs, { ...refs[0] }), [refs[1]])
            narrowed++
          }
        }
      }
      assert.ok(JSON.stringify(cards) === before)
    }
    assert.ok(narrowed > 0)
    t.diagnostic('Проверено частичных выборок ' + narrowed)
  })
}

const archive = process.env.GLAS_CRM_STATE
test('Сравнение не превышает лимит и исключает исчезнувшие позиции', {
  skip: !archive && 'Нужен архив GLAS_CRM_STATE с несколькими карточками'
}, async () => {
  let tested = false
  for (const { cards } of await campaigns(archive!)) {
    const refs = cards.flatMap(card => card.result?.items.map(item => ({ key: card.key, itemId: item.itemId })) ?? [])
    if (refs.length <= limit) continue
    const first = refs.slice(0, limit)
    const selected = refs.reduce<Selection[]>(changeSelection, [])
    assert.deepEqual(selected, first)
    const reduced = changeSelection(selected, first[0])
    assert.deepEqual(changeSelection(reduced, refs[limit]), [...first.slice(1), refs[limit]])
    assert.deepEqual(selected, first)
    const remaining = cards.filter(c => c.key !== first[0].key)
    const kept = availablePositions(selected, remaining)
    assert.deepEqual(kept, first.filter(ref => ref.key !== first[0].key))
    assert.deepEqual(availablePositions(kept, cards), kept)
    const other = refs.find(ref => ref.key !== first[0].key && ref.itemId !== first[0].itemId)
    if (!other) continue
    const mismatched = { key: other.key, itemId: first[0].itemId }
    assert.ok(!selectedPosition(first[0], mismatched))
    if (!refs.some(ref => selectedPosition(ref, mismatched))) assert.deepEqual(availablePositions([mismatched], cards), [])
    tested = true
  }
  assert.ok(tested)
})

test('Фильтры и правки используют один десятичный формат', () => {
  for (const separator of [' ', '\u00a0', '\u202f']) {
    assert.equal(numberValue('1' + separator + '000,00'), 10 ** 3)
  }
  for (const raw of ['0xff', '1e5', '1 25 7', '']) assert.ok(Number.isNaN(numberValue(raw)))
})

import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import type { State } from '../shared.ts'
import { compareOffers, matchesAcrossOffers, priceSummary } from '../src/compare-offers.ts'
import { indicators, isPrice } from '../src/position-data.ts'
import type { ProjectedCard } from '../src/position-export.ts'

test('Пустое сравнение не создаёт строк', () => {
  assert.deepEqual(compareOffers([], [], []), { columns: [], rows: [], separated: false })
})

const path = process.env.GLAS_JOURNAL_SNAPSHOT
test('Сравнение сохраняет факты каждой позиции и не смешивает цену за тонну, сумму и разные условия', {
  skip: !path && 'Требуется локальный снимок разговоров GLAS_JOURNAL_SNAPSHOT'
}, async t => {
  const state: State = JSON.parse(await readFile(path!, 'utf8'))
  const before = JSON.stringify(state)
  let offers = 0, prices = 0, checks = 0, amounts = 0, same = 0
  for (const campaign of state.campaigns) {
    const schema = campaign.config.fields
    const cards: ProjectedCard[] = state.calls.filter(a => a.campaignId === campaign.id && a.result?.items.length)
      .map(call => ({ key: call.id, company: call.company, phone: call.phone, result: call.result, call }))
    const refs = cards.flatMap(c => c.result!.items.map(item => ({ key: c.key, itemId: item.itemId })))
    for (const [index, ref] of refs.entries()) {
      const expected = cards.find(c => c.key === ref.key)!
      const item = expected.result!.items.find(i => i.itemId === ref.itemId)!
      const source = indicators(expected.result, expected.call, item, expected.call?.schema?.fields ?? schema)
      const { rows, columns } = compareOffers(refs.slice(index, index + 3), cards, schema)
      assert.equal(columns[0].offer?.call?.id, expected.call!.id)
      for (const row of source.filter(r => r.kind !== 'empty')) {
        const projected = rows.find(r => r.cells[0]?.id === row.id)
        assert.deepEqual(projected?.cells[0], row)
        if (row.basis) {
          assert.equal(projected?.price, false)
          assert.equal(projected?.cells.filter(Boolean).length, 1)
          amounts++
        }
        if (row.kind === 'check') checks++
        if (row.field && isPrice(row.field)) prices++
      }
      const deleted = compareOffers([ref], cards.filter(c => c.key !== ref.key), schema)
      assert.equal(deleted.columns[0].offer, undefined)
      assert.deepEqual(deleted.rows, [])
      offers++
    }
    for (let i = 0; i < refs.length; i++) {
      for (let j = i + 1; j < refs.length; j++) {
        const comparison = compareOffers([refs[i], refs[j]], cards, schema)
        const { rows, columns } = comparison
        const { parameters, price, delta } = priceSummary(comparison)
        for (const row of rows) {
          if (!parameters.includes(row)) {
            assert.equal(row.price, true)
            row.cells.forEach((cell, index) => {
              if (cell) assert.equal(price[index], cell)
            })
          }
          if (row.cells.some(cell => !cell || cell.kind !== 'saved' || cell.basis)) {
            assert.equal(matchesAcrossOffers(row), false)
          } else {
            const values = row.cells.map(cell => cell!.text.trim())
            assert.equal(matchesAcrossOffers(row), new Set(values).size === 1)
          }
        }
        const commonPrice = rows.find(row => row.price && !parameters.includes(row) && row.cells.every(Boolean))
        if (!commonPrice) assert.equal(delta, undefined)
        else {
          const values = commonPrice.cells.map((cell, index) => Number(columns[index].offer!.raw(cell!)))
          assert.equal(delta, Math.round(Math.abs(values[0] - values[1]) * 100) / 100)
        }
        for (const row of rows.filter(r => r.price && r.cells.every(Boolean))) {
          assert.equal(columns[0].offer?.product, columns[1].offer?.product)
          assert.ok(row.cells.every(c => c?.kind === 'saved' && !c.basis))
          assert.equal(columns[0].offer!.find('vat')?.kind, 'saved')
          assert.equal(columns[1].offer!.find('vat')?.kind, 'saved')
          assert.ok(!row.detail?.includes('Уточнить'))
          same++
        }
      }
    }
  }
  assert.ok(offers && prices && checks)
  assert.equal(JSON.stringify(state), before)
  t.diagnostic('Позиций ' + offers + ', цен и запросов ' + prices + ', на сверку ' + checks +
    ', отдельных сумм ' + amounts + ', пар с общей строкой цены ' + same)
})

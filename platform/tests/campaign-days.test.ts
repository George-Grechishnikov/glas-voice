import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import type { Call, State } from '../shared.ts'
import { indexDays, weekWindow } from '../src/campaign-days.ts'

test('Без звонков календарь не показывает вымышленный период', () => {
  assert.equal(weekWindow(indexDays([], 'Europe/Moscow')), null)
})

for (const source of ['GLAS_BOARD_SNAPSHOT', 'GLAS_JOURNAL_SNAPSHOT']) {
  const snapshot = process.env[source]
  test('Календарь · каждый звонок входит ровно в один период · ' + source, {
    skip: !snapshot && 'Нужен локальный снимок ' + source
  }, async () => {
    const state: State = JSON.parse(await readFile(snapshot!, 'utf8'))
    assert.ok(state.calls.length)
    for (const campaign of state.campaigns) {
      const calls = state.calls.filter(call => call.campaignId === campaign.id)
      const zone = campaign.config.phone.timezone
      const index = indexDays(calls, zone)
      let window = weekWindow(index)
      const visited: Call[] = []
      const ends = new Set<string>()
      while (window) {
        assert.equal(window.week.length, 7)
        assert.ok(!ends.has(window.to))
        ends.add(window.to)
        for (const row of window.week) {
          assert.equal(row.answered, row.calls.filter(c => c.status === 'answered').length)
          for (const call of row.calls) {
            assert.equal(new Date(call.started).toLocaleDateString('sv-SE', { timeZone: zone }), row.date)
            visited.push(call)
          }
        }
        if (!window.previous) break
        const earlier = weekWindow(index, window.previous)
        assert.equal(earlier?.next, window.to)
        window = earlier
      }
      assert.deepEqual(visited.map(c => c.id).sort(), calls.map(c => c.id).sort())
    }
  })
}

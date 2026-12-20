import assert from 'node:assert/strict'
import test from 'node:test'
import { tradeNumbers } from '../language/evidence.ts'

// Isolate the unit from the sales conversation. No supplier or offer data.
test('Уточнение «за одну тонну» не меняет объём партии', () => {
  assert.deepEqual(tradeNumbers('за одну тонну'), tradeNumbers('за тонну'))
  assert.deepEqual(tradeNumbers('за одну тонну'), [])
  assert.deepEqual(tradeNumbers('за 1 т.'), [])
  assert.equal(tradeNumbers('одну тонну')[0]?.role, 'volume')
})

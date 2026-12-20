import assert from 'node:assert/strict'
import test from 'node:test'
import { afterDeferral, deferredDetail } from '../server/deferred-detail.ts'
import { norm } from '../language/evidence.ts'

test('При неизвестном виде культуры переходим к цене, без выдуманной позиции', () => {
  const product = norm('А какая именно культура?')
  const field = deferredDetail(product, 'я пока не могу подсказать')
  assert.equal(field, 'offer')
  assert.equal(deferredDetail(product, 'я не знаю давай дальше продолжим'), field)
  const plan = afterDeferral({ deferred: new Set([field]), attempted: new Set(), measure: new Set() }, true)
  assert.ok(plan)
  assert.match(plan.fallback, /за тонну/u)
  assert.equal(plan.done, false)
  assert.ok(plan.repeats(product))
  assert.equal(deferredDetail(product, 'нет'), undefined)
})

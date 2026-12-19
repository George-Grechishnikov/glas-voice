import test from 'node:test'
import assert from 'node:assert/strict'
import { id, Problem } from '../server/domain.ts'
import { ReviewJobs } from '../server/review-jobs.ts'

test('Повторный разбор одной записи блокируется до завершения первой задачи', async () => {
  const jobs = new ReviewJobs()
  const callId = id()
  const pending = Promise.withResolvers<void>()
  const first = jobs.run(callId, () => pending.promise)
  assert.ok(jobs.has(callId))
  await assert.rejects(jobs.run(callId, async () => assert.fail('Вторая задача запущена')),
    error => error instanceof Problem && error.statusCode === 409)
  assert.equal(jobs.size, 1)
  pending.resolve()
  await first
  assert.equal(jobs.size, 0)
})

test('Ошибка обработчика освобождает запись для нового разбора', async () => {
  const jobs = new ReviewJobs()
  const callId = id()
  const failure = new Error()
  await assert.rejects(jobs.run(callId, async () => { throw failure }), failure)
  assert.ok(!jobs.has(callId))
  assert.equal(await jobs.run(callId, async () => callId), callId)
  assert.equal(jobs.size, 0)
})

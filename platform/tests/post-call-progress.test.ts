import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Call, State } from '../shared.ts'
import { stopMedia } from '../server/dialer.ts'
import { analyzeRecording } from '../server/call-completion.ts'
import { callEvents } from '../server/call-events.ts'
import { reviewAfterCall } from '../server/local-review.ts'
import { id, Problem } from '../server/domain.ts'
import { progress, ReviewJobs } from '../server/review-jobs.ts'

test('Отбой до запуска анализа действует, запоздалый отбой не останавливает анализ', () => {
  const running = new AbortController()
  stopMedia({ ended: null }, running)
  assert.ok(running.signal.aborted)
  const analysis = new AbortController()
  const started = progress(undefined, 'recording')
  for (const call of [{ ended: null, analysisProgress: started }, { ended: started.startedAt }]) {
    assert.throws(() => stopMedia(call, analysis), e => e instanceof Problem && e.statusCode === 409)
    assert.equal(analysis.signal.aborted, false)
  }
})

test('Один таймер для всех этапов, черновик сохраняется только до конца задачи', async () => {
  const jobs = new ReviewJobs()
  const callId = id()
  const first = progress(undefined, 'transcript')
  const check = progress(first, 'verification', 1)
  assert.equal(first.startedAt, check.startedAt)
  assert.equal(progress(check, 'extraction').draftItems, check.draftItems)
  assert.equal(progress(check, 'saving', 0).draftItems, 0)
  const snapshot = { id: callId, ended: first.startedAt }
  await jobs.run(callId, async report => {
    report('verification')
    const row: typeof snapshot & Pick<Call, 'analysisProgress'> = { ...snapshot }
    jobs.annotate([row])
    assert.equal(row.analysisProgress?.stage, 'verification')
    report('saving')
    assert.equal(row.analysisProgress?.stage, 'verification')
  })
  jobs.annotate([snapshot])
  assert.equal('analysisProgress' in snapshot, false)
})

if (process.env.GLAS_TEST_LOCAL_OFFERS === '1') test('Архив · после отбоя и отмены проверки в черновике остаются найденные партии', async () => {
  const response = await fetch('http://127.0.0.1:4343/api/state', { redirect: 'error', signal: AbortSignal.timeout(6000) })
  assert.ok(response.ok)
  const data: State = await response.json()
  const source = data.calls.find(c => c.giga && c.status === 'answered' && c.ended && c.schema && c.result?.items.length)
  assert.ok(source?.schema && source.ended)
  const campaign = data.campaigns.find(c => c.id === source.campaignId)
  assert.ok(campaign)
  const config = { ...campaign.config, fields: source.schema.fields, stages: source.schema.stages }
  const call: Call = { ...source, ended: null, result: null, analysis: undefined }
  const draft = reviewAfterCall(config, { ...call, ended: source.ended })
  assert.ok(draft.result.items.length)
  const controller = new AbortController()
  const journal = callEvents(call, config, controller.signal)
  journal.handlers.onEvent?.('end', { endedAt: source.ended })
  assert.equal(call.analysisProgress?.stage, 'recording')
  assert.throws(() => stopMedia(call, controller), Problem)
  assert.ok(!controller.signal.aborted)
  controller.abort()
  await analyzeRecording(call, config, journal.close(), controller.signal, () => {}, journal.report)
  assert.equal(call.result?.action, 'manager_review')
  assert.equal(call.result?.acceptance, undefined)
  assert.equal(call.result?.callbackAt, null)
  assert.deepEqual(call.result?.items, draft.result.items)
  assert.equal(call.analysis?.status, 'failed')
})

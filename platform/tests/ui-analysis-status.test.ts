import { test } from 'node:test'
import assert from 'node:assert/strict'
import { now, review } from '../server/domain.ts'
import { analysisStage, analysisStatus, crmNotice } from '../src/analysis-status.ts'
import type { State } from '../shared.ts'

// Only UI lifecycle flags, no generated conversations or business facts.
const timestamp = now()
const live = { ended: null, status: 'answered', source: 'platform', result: null } as const
const progress = { stage: 'verification', startedAt: timestamp, updatedAt: timestamp } as const
const saved = { ...live, ended: timestamp, result: review('') }

test('Журнал · различает разговор, обработку после отбоя и повторную проверку', () => {
  assert.equal(analysisStatus(live), undefined)
  assert.equal(analysisStatus({ ...live, analysisProgress: progress })?.label, 'Идёт анализ')
  assert.equal(analysisStage[progress.stage], 'Сверяем реплики с записью')
  assert.equal(analysisStatus({ ...saved, analysisProgress: progress })?.label, 'Повторный анализ')
  assert.equal(analysisStatus(saved)?.state, 'review')
})

test('Архив · уведомление о записи в CRM только после обновления текущего контакта', {
  skip: process.env.GLAS_TEST_LOCAL_OFFERS !== '1' && 'Требуется локальный архив'
}, async () => {
  const response = await fetch('http://127.0.0.1:4343/api/state', {
    redirect: 'error', signal: AbortSignal.timeout(6000)
  })
  assert.ok(response.ok)
  const { calls, contacts }: State = await response.json()
  const current = calls.find(c => contacts.some(p => p.lastCallId === c.id && p.result) &&
    c.analysis?.status === 'completed' && !c.error && !c.analysis.localBackup)
  assert.ok(current)
  assert.ok(crmNotice(current, contacts)?.startsWith('CRM обновлена'))
  assert.equal(crmNotice({ ...current, analysisProgress: progress }, contacts), undefined)
  assert.equal(crmNotice({ ...current, ended: null }, contacts), undefined)
  assert.equal(crmNotice(current, []), undefined)
  for (const c of calls.filter(c => !contacts.some(p => p.lastCallId === c.id))) {
    assert.equal(crmNotice(c, contacts), undefined)
  }
})

test('Журнал · статус анализа учитывает сбой, ожидание проверки и сохранение результата', () => {
  const analysis = { model: 'local-evidence-v1', status: 'completed' as const, mentions: [] }
  const completed = { ...saved, analysis }
  assert.equal(analysisStatus(completed)?.state, 'review')
  for (const refusal of ['refused_do_not_call', 'refused_non_target'] as const) {
    assert.equal(analysisStatus({ ...completed, result: { ...saved.result, refusal } })?.state, 'blocked')
  }
  assert.equal(analysisStatus({ ...saved, analysis: { ...analysis, status: 'failed' } })?.state, 'failed')
  assert.equal(analysisStatus({ ...completed, result: null }), undefined)
  const done = { ...completed, result: { ...saved.result, action: 'complete' as const } }
  assert.equal(analysisStatus(done)?.state, 'done')
  assert.equal(analysisStatus({ ...done, ended: null }), undefined)
  assert.equal(analysisStatus({ ...done, status: 'no_answer' }), undefined)
  assert.equal(analysisStatus({ ...done, source: 'sip-lab' }), undefined)
})

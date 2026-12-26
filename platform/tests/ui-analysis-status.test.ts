import { test } from 'node:test'
import { readFileSync } from 'node:fs'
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
  assert.equal(analysisStatus(saved), undefined)
})

test('Архив · уведомление о записи в CRM только после обновления текущего контакта', {
  skip: !process.env.GLAS_JOURNAL_SNAPSHOT && process.env.GLAS_TEST_LOCAL_OFFERS !== '1' && 'Требуется локальный архив'
}, async () => {
  const snapshot = process.env.GLAS_JOURNAL_SNAPSHOT
  let state: State
  if (snapshot) state = JSON.parse(readFileSync(snapshot, 'utf8'))
  else {
    const response = await fetch('http://127.0.0.1:4343/api/state', {
      redirect: 'error', signal: AbortSignal.timeout(6000)
    })
    assert.ok(response.ok)
    state = await response.json()
  }
  const { calls, contacts } = state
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

test('Журнал · статус анализа учитывает сбой, отказ от разговора и сохранение результата', () => {
  const analysis = { model: 'local-evidence-v1', status: 'completed' as const, mentions: [] }
  const completed = { ...saved, analysis }
  // A fallback action is not evidence of a gap or disputed number.
  assert.equal(analysisStatus(completed)?.state, 'done')
  assert.equal(analysisStatus({ ...completed, result: { ...saved.result, conversationDeclined: true } })?.state, 'declined')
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

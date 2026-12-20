import { test } from 'node:test'
import assert from 'node:assert/strict'
import { isDeepStrictEqual } from 'node:util'
import type { State } from '../shared.ts'
import { fieldRole } from '../field-roles.ts'
import { verifyResult } from '../server/analysis.ts'
import { tradeNumbers } from '../server/analysis-language.ts'
import { localBackup } from '../server/call-completion.ts'
import { livePlan } from '../server/live-conversation.ts'
import { buyerContext } from '../server/giga-turn.ts'
import { localReview } from '../server/local-review.ts'

const archived = { skip: process.env.GLAS_TEST_LOCAL_OFFERS !== '1' && 'Требуется локальная история' }
async function archive(): Promise<State> {
  const request = await fetch('http://127.0.0.1:4343/api/state', {
    redirect: 'error', signal: AbortSignal.timeout(6000)
  })
  assert.ok(request.ok)
  return request.json()
}

test('Архив · локальная подстраховка только при пустом результате, без повторного вызова API', archived, async t => {
  const state = await archive()
  let eligible = 0, rows = 0, failed = 0, protectedCalls = 0
  for (const original of state.calls) {
    const config = state.campaigns.find(c => c.id === original.campaignId)?.config
    if (!config) continue
    const copy = structuredClone(original)
    localBackup(config, copy)
    if (original.giga || original.analysis || original.result?.items.length || original.edited) {
      if (original.analysis?.status !== 'failed') {
        assert.ok(isDeepStrictEqual(copy, original))
        protectedCalls++
      }
    }
    if (!copy.analysis?.localBackup || original.analysis?.localBackup) continue
    eligible++
    if (original.analysis?.status === 'failed') {
      assert.equal(copy.analysis.status, 'failed')
      assert.equal(copy.analysis.http, original.analysis.http)
      failed++
    }
    assert.ok(copy.result && copy.result.action === 'manager_review')
    assert.ok(isDeepStrictEqual(copy.tools, original.tools))
    assert.ok(isDeepStrictEqual(copy.transcript, original.transcript))
    rows += copy.result.items.length
    const snapshot = structuredClone(copy)
    localBackup(config, copy)
    assert.ok(isDeepStrictEqual(copy, snapshot))
  }
  assert.ok(eligible && rows && protectedCalls)
  t.diagnostic('Резерв сработал на ' + eligible + ' разговорах, позиций ' + rows +
    ', сохранено ошибок провайдера ' + failed + ', защищённых записей ' + protectedCalls)
})

test('Архив · две реплики об одном весе, без фиктивного подтверждения', archived, async t => {
  const state = await archive()
  let pairs = 0
  for (const call of state.calls) {
    const cfg = state.campaigns.find(c => c.id === call.campaignId)?.config
    if (!cfg || call.status !== 'answered') continue
    const { result } = localReview(cfg, call)
    for (const row of result.items) {
      const weight = row.fields.volume
      if (weight?.value == null || weight.readbackMs != null || !weight.related?.length) continue
      assert.equal(weight.confirmedMs, undefined)
      if (weight.audio) {
        const { method, ms, endMs } = weight.audio
        const rows = method === 'context' ? call.transcriptState?.secondPass :
          method === 'giga' ? call.transcriptState?.gigaPass : call.transcriptState?.focusedPass
        assert.ok(rows?.some(r => r.ms === ms && r.endMs === endMs && r.text.trim()))
        assert.ok(isDeepStrictEqual(verifyResult(cfg, call, result).items.find(i => i.itemId === row.itemId)?.fields.volume, weight))
        continue
      }
      const [earlier] = weight.related
      assert.ok(weight.ms != null && earlier.ms < weight.ms)
      for (const source of [weight, earlier]) {
        assert.ok(call.transcript.some(line => line.speaker === 'user' && line.source !== 'local' &&
          line.ms === source.ms && line.text.trim() === source.quote))
        const masses = tradeNumbers(source.quote!).filter(n => n.role === 'volume')
        assert.ok(masses.length === 1 && masses[0].unit === 't' && masses[0].value === weight.value)
      }
      const checked = verifyResult(cfg, call, result)
      assert.ok(isDeepStrictEqual(checked.items.find(i => i.itemId === row.itemId)?.fields.volume, weight))
      pairs++
    }
  }
  assert.ok(pairs > 0)
  t.diagnostic('Независимые пары реплик об одном весе — ' + pairs)
})

test('Архив · район, точка вывоза и погрузка сохраняют отдельные приоритеты', archived, async t => {
  const state = await archive()
  let separate = 0, asked = 0
  for (const call of state.calls) {
    if (!call.giga || !call.ended) continue
    const cfg = state.campaigns.find(c => c.id === call.campaignId)?.config
    if (!cfg) continue
    const optional = { ...cfg, fields: cfg.fields.map(f =>
      fieldRole(f) === 'district' ? { ...f, required: false } : f) }
    const moved = { ...cfg, fields: cfg.fields.map(f =>
      fieldRole(f) === 'district' ? { ...f, id: 'moved_' + f.id, role: 'district' } : f) }
    for (let i = 1; i < call.transcript.length; i++) {
      const line = call.transcript[i], question = call.transcript[i - 1]
      if (line.speaker !== 'user' || question.speaker !== 'assistant' || line.source === 'local') continue
      const history = call.transcript.slice(0, i + 1)
      const buyer = buyerContext(history, line.text, question.text, cfg)
      if (!buyer.located || buyer.dispatch?.role !== 'district') continue
      separate++
      assert.equal(buyerContext(history, line.text, question.text, moved).dispatch?.role, 'district')
      assert.notEqual(buyerContext(history, line.text, question.text, optional).dispatch?.role, 'district')
      const plan = livePlan(history, line.text, question.text, history.at(-3)?.text ?? '',
        cfg.phone.timezone, undefined, undefined, cfg.phone.voice, false, cfg)
      if (plan.progressQuestion && /район/u.test(plan.progressQuestion)) {
        assert.equal(plan.progressQuestion.split('?').length, 2)
        assert.ok(!plan.endAfterReply)
        asked++
      }
    }
  }
  assert.ok(separate && asked)
  t.diagnostic('Отдельное состояние района проверено на ' + separate + ' ходах, приоритет вопроса после точки вывоза — ' + asked)
})

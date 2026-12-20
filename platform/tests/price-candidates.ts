import assert from 'node:assert/strict'
import { isDeepStrictEqual } from 'node:util'
import type { AnalysisReceipt, Call, Result } from '../shared.ts'
import { tradeNumbers } from '../language/evidence.ts'
import { priceCandidates } from '../server/price-candidates.ts'

// Runs on the same recorded calls and actual decoder outputs as the CRM
// replay. No amount, caller, expected phrase or time is supplied to ASR.
export function checkPriceCandidates(call: Call, analysis: AnalysisReceipt, result: Result): number {
  const snapshot = { ...call, analysis }
  const before = structuredClone({ snapshot, result })
  const hints = priceCandidates(snapshot, result)
  assert.ok(isDeepStrictEqual(before, { snapshot, result }), 'Подсказка изменила исходные данные или решение')
  assert.ok(isDeepStrictEqual(hints, analysis.priceCandidates ?? []), 'Подсказки не воспроизводятся по записи')
  if (!hints.length) return 0
  const state = call.transcriptState!
  for (const hint of hints) {
    assert.ok(hint.rubles > 0 && Number.isFinite(hint.rubles))
    assert.ok(0 <= hint.ms && hint.ms < hint.endMs && hint.endMs <= call.durationMs)
    assert.ok(hint.relatedMs.length && hint.relatedMs.every(ms =>
      call.transcript.some(l => !l.source && l.ms === ms)))
    const evidence = (text: string) => tradeNumbers(text).some(n => n.value === hint.rubles &&
      !n.shorthand && !n.superseded && (hint.kind === 'split' || n.unit === 'RUB/t'))
    const at = hint.kind === 'split' ? hint.relatedMs.at(-1) : hint.ms
    const repeat = state.gigaPass?.find(g => g.ms === at && evidence(g.text) && evidence(g.raw))
    assert.ok(repeat, 'Нет подтверждения на дорожке собеседника')
    assert.ok([...state.secondPass ?? [], ...state.focusedPass ?? []].some(s =>
      s.ms < repeat.endMs && s.endMs > repeat.ms && evidence(s.text)), 'Нет второго распознавания суммы')
    if (hint.kind === 'split') {
      const [a, b] = hint.relatedMs.map(ms => call.transcript.find(l => l.speaker === 'user' && l.ms === ms))
      assert.ok(a && b && a.ms === hint.ms && b.ms < hint.endMs)
      assert.equal(tradeNumbers(a.text)[0].value + tradeNumbers(b.text)[0].value, hint.rubles)
    } else {
      assert.ok(call.transcript.some(l => l.speaker === 'user' && hint.relatedMs.includes(l.ms) &&
        tradeNumbers(l.text).some(n => n.unit === 'incompatible' && n.value === hint.rubles)))
    }
  }

  // Withhold one real channel at a time. A missing decoder must not turn
  // a contradiction into an accepted suggestion even on a repeated review.
  const independent = structuredClone(snapshot)
  delete independent.transcriptState!.gigaPass
  assert.equal(priceCandidates(independent, result).length, 0)
  const context = structuredClone(snapshot)
  delete context.transcriptState!.secondPass
  delete context.transcriptState!.focusedPass
  assert.equal(priceCandidates(context, result).length, 0)
  return hints.length
}

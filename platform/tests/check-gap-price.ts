import assert from 'node:assert/strict'
import type { Call, Config, Fact, Result } from '../shared.ts'
import { tradeNumbers } from '../language/evidence.ts'
import { verifyResult } from '../server/analysis.ts'
import type { GapPriceConflict } from '../shared.ts'
import { overlaps } from '../language/turn-audio.ts'
import { evidenceClips, factStatus } from '../src/position-data.ts'

// Unlike a live turn, a lost price has to survive a two-engine audit.
// Derive expectations solely from the archived recording and timestamps.
export function checkGapPrice(call: Call, result: Result, role: string | undefined, fact: Fact) {
  const clip = fact.audio, state = call.transcriptState
  assert.ok(state && clip?.method === 'gap')
  assert.equal(role, 'price')
  assert.equal(fact.value, null)
  assert.ok(fact.draftRubles && fact.draftRubles > 0)
  assert.equal(result.action, 'manager_review')
  assert.equal(fact.ms, clip.ms)
  assert.ok(fact.quote && !fact.toolCallId && fact.confirmedMs == null && fact.readbackMs == null)
  const lost = state.gaps.find(g => g.ms === clip.gap.ms && g.endMs === clip.gap.endMs)
  assert.ok(lost && lost.speaker === 'user' && !lost.reviewed && !lost.acoustic && !lost.background)
  assert.equal(lost.reason, 'empty_transcript')
  const context = state.secondPass?.find(r => r.ms === clip.context.ms && r.endMs === clip.context.endMs)
  const other = state.gigaPass?.find(r => r.ms === clip.ms && r.endMs === clip.endMs)
  assert.ok(context && other && context.text.trim() === fact.quote && other.text.trim() === fact.quote)
  assert.equal(clip.ms, Math.min(lost.ms, context.ms))
  assert.equal(clip.endMs, Math.max(lost.endMs, context.endMs))
  for (const text of [other.raw, other.text, context.text]) {
    const values = tradeNumbers(text)
    assert.ok(values.length === 1 && values[0].currency === 'RUB' && values[0].value === fact.draftRubles)
    assert.match(text, /тонн[ау]/iu)
  }
  const timeline = call.metrics.transcriptSpans
  const holes = call.metrics.recordingInputHoles
  assert.ok(Array.isArray(timeline) && Array.isArray(holes))
  assert.ok(![...timeline, ...holes].some(t => t.ms < clip.endMs && t.endMs > clip.ms))
  const question = fact.related?.[0]
  assert.ok(question && call.transcript.some(l => l.speaker === 'assistant' && !l.source &&
    l.ms === question.ms && l.ms < clip.ms && l.text === question.quote && /за тонну/iu.test(l.text)))
  assert.ok(evidenceClips(call, fact).some(c => c.ms === clip.ms && c.text === fact.quote))
  assert.match(factStatus('price', fact), /сверить/iu)
}

export function checkGapConflicts(call: Call, result: Result, conflicts: GapPriceConflict[] = []) {
  const state = call.transcriptState!
  for (const clip of conflicts) {
    assert.ok(clip.ms >= 0 && clip.ms < clip.endMs && clip.endMs <= call.durationMs)
    assert.ok(state.secondPass?.some(r => overlaps(r, clip) && r.text === clip.first))
    assert.ok(state.gigaPass?.some(r => overlaps(r, clip) && r.text === clip.second))
    assert.ok(state.gaps.some(g => g.speaker === 'user' && !g.reviewed && overlaps(g, clip)))
    const a = tradeNumbers(clip.first), b = tradeNumbers(clip.second)
    assert.ok(a.length === 1 && b.length === 1 && a[0].role === 'price' && b[0].role === 'price')
    assert.ok(a[0].value !== b[0].value || a[0].currency !== b[0].currency ||
      a[0].basis !== b[0].basis || a[0].unit !== b[0].unit)
    for (const row of result.items) {
      for (const f of Object.values(row.fields)) {
        if (f.audio?.method === 'gap') assert.ok(!overlaps(f.audio, clip))
      }
    }
  }
  return conflicts.length
}

// Remove one recorded source at a time. Neither model on its own may
// validate the stored fact, even when the candidate still has its quote.
export function checkGapDependencies(config: Config, call: Call, result: Result, itemId: string, field: string) {
  const fact = result.items.find(i => i.itemId === itemId)?.fields[field]
  const clip = fact?.audio
  assert.ok(clip?.method === 'gap' && fact?.related?.length)
  function rejected(copy: Call) {
    const after = verifyResult(config, copy, result)
    const row = after.items.find(i => i.itemId === itemId)?.fields[field]
    assert.ok(row?.value == null && row?.draftRubles == null)
  }
  for (const key of ['secondPass','gigaPass'] as const) {
    const copy = structuredClone(call)
    delete copy.transcriptState![key]
    rejected(copy)
  }
  const noGap = structuredClone(call)
  noGap.transcriptState!.gaps = noGap.transcriptState!.gaps.filter(g => g.ms !== clip.gap.ms)
  rejected(noGap)
  const noQuestion = structuredClone(call)
  noQuestion.transcript = noQuestion.transcript.filter(l => l.ms !== fact.related![0].ms)
  rejected(noQuestion)
}

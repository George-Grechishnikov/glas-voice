import { checkGapConflicts, checkGapDependencies, checkGapPrice } from './check-gap-price.ts'
import { checkAcceptance } from './check-acceptance.ts'
import { checkPositionExport } from './check-position-export.ts'
import { archiveVersions } from './archived-config.ts'
import { checkPriceCandidates } from './price-candidates.ts'
import test from 'node:test'
import assert from 'node:assert/strict'
import { isDeepStrictEqual } from 'node:util'
import { isAbsolute, join } from 'node:path'
import { existsSync, readFileSync } from 'node:fs'
import { z } from 'zod'
import type { Call, State } from '../shared.ts'
import { fieldRole } from '../field-roles.ts'
import { reconciliation } from '../language/evidence.ts'
import { cropMentions } from '../language/crops.ts'
import { localReview, reviewRecording } from '../server/local-review.ts'
import { withWhisper } from '../server/asr-worker.ts'
import { recover, callerTimeline } from '../server/transcript.ts'
import { supplementalWindows } from '../server/giga-review.ts'
import { verifyResult } from '../server/analysis.ts'
import { vat } from '../server/analysis-field.ts'

const archive = { skip: process.env.GLAS_TEST_LOCAL_OFFERS !== '1' && 'Нужна локальная история' }
const replay = { skip: process.env.GLAS_TEST_ARCHIVE_AUDIO !== '1' && 'Нужны записи и локальные модели' }
async function history(): Promise<State> {
  const res = await fetch('http://127.0.0.1:4343/api/state', { redirect: 'error', signal: AbortSignal.timeout(6000) })
  assert.ok(res.ok)
  return res.json()
}

// No field overrides, reference prices or phone numbers are passed to the
// decoder. The optional annotations are loaded only AFTER all replays.
const label = z.object({
  id: z.string(), field: z.enum(['price','volume','vat']), crop: z.string(),
  proof: z.string(), value: z.unknown()
})
type Prediction = { id: string, field: string, crop: string, value: unknown, provisional?: boolean }
function score(predicted: Prediction[], ids: Set<string>, file: string) {
  const rows = z.array(z.looseObject({ id: z.string(), proof: z.string() })).parse(JSON.parse(readFileSync(file, 'utf8')))
  const expected = z.array(label).parse(rows.filter(r => r.proof === 'явно' && ids.has(r.id)))
  const key = (r: Prediction) => {
    const crops = cropMentions(r.crop)
    assert.equal(crops.length, 1, 'Нужна однозначная культура')
    return JSON.stringify([r.id, crops[0].id, r.field])
  }
  const available = new Map(expected.map(r => [key(r), r.value]))
  assert.ok(available.size && available.size === expected.length, 'Повторяющиеся партии требуют отдельной разметки')
  const seen = new Set<string>()
  let saved = 0, provisional = 0, wrong = 0, unlabelled = 0
  const fields = new Map<string, { expected: number, saved: number, provisional: number }>()
  for (const { field } of expected) {
    const count = fields.get(field) ?? { expected: 0, saved: 0, provisional: 0 }
    count.expected++
    fields.set(field, count)
  }
  for (const r of predicted) {
    const k = key(r)
    if (!available.has(k)) { unlabelled++; continue }
    if (!seen.has(k) && available.get(k) === r.value) {
      const count = fields.get(r.field)!
      if (r.provisional) { count.provisional++; provisional++ }
      else { count.saved++; saved++ }
    } else wrong++
    seen.add(k)
  }
  return { expected: expected.length, saved, provisional, wrong, missing: available.size - seen.size, unlabelled,
    fields: Object.fromEntries(fields) }
}

test('Архив · локальным моделям доступны только границы записи, без ручных пометок', archive, async t => {
  const state = await history()
  let turns = 0
  for (const call of state.calls.filter(c => c.recording && c.ended && c.transcriptState)) {
    const before = structuredClone(call)
    const spans = supplementalWindows(call, callerTimeline(call).slice(0, 8))
    assert.ok(spans.length <= 16)
    for (const [i, span] of spans.entries()) {
      assert.deepEqual(Object.keys(span).sort(), ['endMs', 'ms'])
      assert.ok(span.ms >= (spans[i-1]?.endMs ?? 0) && span.endMs <= call.durationMs)
      assert.ok(!call.transcriptState?.gaps.some(g => g.speaker === 'user' && g.reviewed && g.ms < span.endMs && g.endMs > span.ms))
    }
    assert.ok(isDeepStrictEqual(before, call))
    turns += spans.length
  }
  assert.ok(turns > 0)
  t.diagnostic('Окон проверки ' + turns)
})

test('Архив · все доступные записи, независимая сверка CRM на копиях', replay, async t => {
  const state = await history()
  const directory = process.env.GLAS_TEST_AUDIO_DIR ?? join(import.meta.dirname, '../.runtime/audio')
  assert.ok(isAbsolute(directory))
  const files = new Set<string>()
  const counters = { accepted: 0, terms: 0, candidates: 0, recoveredPrices: 0, gapConflicts: 0, calls: 0, items: 0, facts: 0, matchedAudio: 0, resolved: 0, pending: 0, review: 0, skipped: 0 }
  const predictions: Prediction[] = []
  const published = archiveVersions()
  for (const original of state.calls.filter(c => c.status === 'answered' && c.ended)) {
    assert.match(original.id, /^[A-Za-z0-9_-]+$/u)
    const path = join(directory, original.id + '.wav')
    if (!original.recording || !existsSync(path)) { counters.skipped++; continue }
    const config = await published(original)
    assert.ok(config && original.transcriptState)
    const signal = new AbortController().signal
    const call: Call = structuredClone(original)
    // Match repeatLocalReview: one Whisper process per recording, no
    // reused context between callers, no persistent changes to the CRM.
    const { analysis, result } = await withWhisper(path, signal, async pass => {
      await recover(call, path, signal, pass)
      return reviewRecording(config, call, path, signal, pass)
    })
    const s = call.transcriptState!
    assert.ok(s.secondStatus === 'processed' && s.local === 'processed')
    assert.ok(s.gigaStatus !== 'failed' && s.focusedStatus !== 'failed' && analysis.status === 'completed')
    assert.ok(isDeepStrictEqual(original.transcript, call.transcript))
    for (const g of original.transcriptState.gaps.filter(g => g.reviewed)) {
      assert.ok(s.gaps.some(r => isDeepStrictEqual(g, r)))
    }
    const verified = verifyResult(config, call, result)
    const again = localReview(config, call)
    assert.ok(isDeepStrictEqual(again.result, result))
    const audit = reconciliation(call, result)
    const before = localReview(config, original).result
    // A replay cannot authorise a new call or revoke an existing refusal.
    assert.equal(result.refusal, before.refusal)
    assert.equal(result.callbackAt, before.callbackAt)
    checkAcceptance(config, call, analysis, result)
    const campaign = state.campaigns.find(c => c.id === call.campaignId)
    assert.ok(campaign)
    checkPositionExport(campaign, { ...call, result, analysis })
    assert.ok(before.action !== 'manager_review' || result.action === 'manager_review' ||
      (result.action === 'complete' && result.acceptance?.card))
    assert.equal(result.items.length, before.items.length)
    files.add(call.id)
    counters.calls++
    if (counters.calls % 10 === 0) t.diagnostic('Проверено записей ' + counters.calls)
    counters.candidates += checkPriceCandidates(call, analysis, result)
    counters.gapConflicts += checkGapConflicts(call, result, analysis.gapPriceConflicts)
    counters.accepted += Number(!!result.acceptance?.card)
    counters.terms += result.acceptance?.terms.length ?? 0
    counters.resolved += audit.resolved.length
    counters.pending += audit.pending.length
    counters.items += result.items.length
    counters.review += Number(result.action === 'manager_review')
    const schema = config.fields.filter(f => f.scope === 'item')
    const cropKey = schema.find(f => fieldRole(f) === 'culture')?.id
    for (const row of result.items) {
      const check = verified.items.find(r => r.itemId === row.itemId)
      assert.ok(check)
      for (const field of schema) {
        const f = row.fields[field.id]
        if (f?.value == null && f?.draftRubles == null) continue
        assert.ok(isDeepStrictEqual(check.fields[field.id], f))
        if (f.audio?.method === 'gap') {
          checkGapPrice(call, result, fieldRole(field), f)
          checkGapDependencies(config, call, result, row.itemId, field.id)
          counters.recoveredPrices++
        } else if (f.audio?.clarification === 'split') {
          assert.equal(fieldRole(field), 'price')
          assert.equal(result.action, 'manager_review')
          assert.ok(!result.acceptance?.terms.includes(row.itemId))
          for (const remove of ['giga', 'whisper', 'repeat']) {
            const copy = structuredClone(call)
            const state = copy.transcriptState!
            if (remove === 'giga') delete state.gigaPass
            if (remove === 'whisper') {
              delete state.focusedPass
              delete state.secondPass
            }
            if (remove === 'repeat') copy.transcript = copy.transcript.filter(l => l.ms !== f.audio!.ms)
            const changed = verifyResult(config, copy, result)
            const fieldAfter = changed.items.find(r => r.itemId === row.itemId)?.fields[field.id]
            assert.ok(fieldAfter?.value == null && fieldAfter?.draftRubles == null)
          }
        } else assert.ok(f.toolCallId || call.transcript.some(l => l.speaker === 'user' && l.source !== 'local' &&
          l.ms === f.ms && f.quote && l.text.includes(f.quote)))
        if (f.draftRubles == null) counters.facts++
        if (f.audio) {
          counters.matchedAudio++
          const clip = f.audio
          const readings = clip.method === 'context' ? s.secondPass : clip.method === 'focused' ? s.focusedPass : s.gigaPass
          assert.ok(readings?.some(r => r.ms === clip.ms && r.endMs === clip.endMs && r.text.trim()))
          assert.equal(f.confirmedMs, undefined)
        }
        const role = fieldRole(field)
        if (!cropKey || !role || !['price','vat','volume'].includes(role)) continue
        if (f.audio?.method === 'context' && f.audio.supersedesMs != null && !call.metrics.transcriptSpans) {
          // Untimed historical turns require a second, independent
          // reading of the whole correction on the same incoming clip.
          const { ms, endMs, supersedesMs } = f.audio
          const related = f.related?.find(q => q.ms === supersedesMs)
          assert.ok(related && call.transcript.some(l => l.speaker === 'user' && l.ms === related.ms && l.text === related.quote))
          assert.ok(call.transcriptState?.gigaPass?.some(g => g.ms === ms && g.endMs === endMs))
          for (const key of ['gigaPass', 'secondPass'] as const) {
            const copy = structuredClone(call)
            delete copy.transcriptState![key]
            const checked = verifyResult(config, copy, result)
            assert.equal(checked.items.find(r => r.itemId === row.itemId)?.fields[field.id].value, null)
          }
        }
        const value = role === 'vat' && typeof f.value === 'string' ? vat(f.value) : f.value ?? f.draftRubles
        const provisional = f.audio?.method === 'gap' || f.audio?.clarification === 'split'
        predictions.push({ id: call.id, crop: String(row.fields[cropKey].value), field: role, value, provisional })
      }
    }
  }
  assert.ok(counters.calls > 0 && counters.matchedAudio > 0)
  t.diagnostic(JSON.stringify(counters))
  if (process.env.GLAS_TEST_AUDIO_LABELS) {
    const report = score(predictions, files, process.env.GLAS_TEST_AUDIO_LABELS)
    t.diagnostic(JSON.stringify(report))
    assert.equal(report.wrong, 0, 'Есть несовпадение с зафиксированной независимой разметкой')
  }
})

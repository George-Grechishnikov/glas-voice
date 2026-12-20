import type { Call, Fact, Gap, GapPriceConflict, Result, TranscriptState } from '../shared.ts'
import { recognitionConflicts } from '../shared.ts'
import { overlaps } from '../language/turn-audio.ts'
import { cropMentions } from '../language/crops.ts'
import type { EvidenceText } from './analysis-field.ts'
import { compareReadings, norm, numericText, tradeNumbers } from './analysis-language.ts'
import { currentLot, lotReference } from './analysis-lot.ts'
import { answerPrompt, uncertainScale } from './commercial.ts'

// This is stricter than a streamed answer. Both currency and weight must
// be spoken by the seller, even if the question supplies them as well.
function fullRate(text: string) {
  const values = tradeNumbers(text)
  const n = values[0]
  if (values.length !== 1 || n.role !== 'price' || n.currency !== 'RUB' || n.unit === 'incompatible' ||
      n.shorthand || n.superseded || uncertainScale(text) || !Number.isSafeInteger(n.value) || n.value <= 0) return
  const spoken = numericText(text).replace(/[.!, ]+$/u, '').trim()
  if (/^(?:ну,? )?\d+ (?:рублей|рубля|рубль|руб|₽) (?:за тонну|тонна)$/u.test(spoken)) return n.value
}

function priceQuestion(call: EvidenceText, gap: Gap, own: string, anchors: string[]) {
  const lines = call.transcript
  const index = lines.findLastIndex(l => l.ms < gap.ms)
  const question = lines[index]
  if (!question || question.speaker !== 'assistant' || question.source) return
  const text = norm(answerPrompt(question.text))
  if (!text.endsWith('?') || !/за тонну/u.test(text) || !/сколько|цен[ауеы]|почем|стоимост/u.test(text) ||
      !/с места|самовывоз/iu.test(question.text) || /достав|чуж|миним|торг|предлаг|друг|втор|или |либо /iu.test(question.text) ||
      tradeNumbers(question.text).length) return
  // A list is not a unique price target. A question may refer back to a
  // single named crop in the active exchange, never to an unrelated one.
  const reference = lotReference(question.text, undefined, own, anchors)
  if (reference === false || reference == null && (cropMentions(question.text).length ||
      !currentLot(lines, index, own, anchors))) return
  if (!lines.slice(0, index).some(l => l.speaker === 'user' && !l.source &&
      lotReference(l.text, undefined, own, [own]) === true)) return
  // A subsequent supplier response could correct an unheard amount.
  // Never supersede a number or resolve a dispute using a gap alone.
  if (lines.some(l => l.speaker === 'user' && (l.ms >= gap.ms ||
      tradeNumbers(l.text).some(n => n.role === 'price'))) ||
      compareReadings(call).some(d => d.field === 'price') || recognitionConflicts(call).length) return
  return question
}

// Compare just one contextual clause to one independent decode covering
// that clause and the missed interval. An overlapping neighbour is not a vote.
function aligned(state: TranscriptState, gap: Gap) {
  const context = state.secondPass?.filter(row => overlaps(row, gap))
  if (context?.length !== 1) return
  const whisper = context[0]
  const ms = Math.min(whisper.ms, gap.ms), endMs = Math.max(whisper.endMs, gap.endMs)
  const span = { ms, endMs }
  const common = Math.min(gap.endMs, whisper.endMs) - Math.max(gap.ms, whisper.ms)
  if (![gap.ms, gap.endMs, whisper.ms, whisper.endMs].every(Number.isSafeInteger) || ms < 0 || endMs > 181000 ||
      common < 240 || common * 2 < Math.max(gap.endMs - gap.ms, whisper.endMs - whisper.ms) ||
      Math.abs(whisper.ms - gap.ms) > 1000 || Math.abs(whisper.endMs - gap.endMs) > 1000 ||
      endMs - ms > 12000) return
  const copies = state.gigaPass?.filter(row => overlaps(row, span))
  if (copies?.length !== 1 || copies[0].ms !== ms || copies[0].endMs !== endMs) return
  return { span, giga: copies[0], whisper }
}

function missed(g: Gap) {
  return g.speaker === 'user' && !g.reviewed && !g.background && !g.acoustic && g.reason === 'empty_transcript'
}

// A lossy interval may explain a conflict even when it cannot supply a
// fact. Preserve the two literal readings. Do not select either amount.
export function gapPriceConflicts(call: Call, result: Result): GapPriceConflict[] {
  const state = call.transcriptState
  if (result.refusal !== 'active' || result.conversationDeclined || !call.recording ||
      state?.secondStatus !== 'processed' || state.gigaStatus !== 'processed') return []
  const conflicts: GapPriceConflict[] = []
  for (const gap of state.gaps.filter(missed)) {
    const pair = aligned(state, gap)
    if (!pair || pair.span.endMs > call.durationMs) continue
    const { span, giga, whisper } = pair
    const spans = call.metrics.transcriptSpans
    if (!Array.isArray(spans) || spans.some(r => !r || overlaps(r, span) &&
        (r.speaker === 'user' || r.endMs > gap.ms))) continue
    const left = tradeNumbers(whisper.text), right = tradeNumbers(giga.text)
    if (left.length !== 1 || right.length !== 1 || left[0].role !== 'price' || right[0].role !== 'price') continue
    const a = left[0], b = right[0]
    if (a.value === b.value && a.currency === b.currency && a.unit === b.unit && a.basis === b.basis) continue
    if (!conflicts.some(r => overlaps(r, span))) conflicts.push({ ...span, first: whisper.text, second: giga.text })
  }
  return conflicts.sort((a,b) => a.ms - b.ms)
}

type RecordedCall = EvidenceText & Partial<Pick<Call, 'recording'|'durationMs'>>
function readGap(call: RecordedCall, gap: Gap, own: string, anchors: string[]): Fact | undefined {
  const state = call.transcriptState!
  const pair = aligned(state, gap)
  if (!pair || !call.durationMs || pair.span.endMs > call.durationMs) return
  const { span, whisper, giga } = pair
  const { ms, endMs } = span
  const value = fullRate(whisper.text)
  if (!value || gap.proposal && fullRate(gap.proposal) !== value || giga.text.trim() !== whisper.text.trim() ||
      fullRate(giga.raw) !== value) return
  const question = priceQuestion(call, gap, own, anchors)
  if (!question) return
  const spans = call.metrics.transcriptSpans
  const holes = call.metrics.recordingInputHoles
  if (!Array.isArray(spans) || !Array.isArray(holes) || holes.some(h => !h || overlaps(h, span)) ||
      spans.some(t => !t || overlaps(t, span)) || call.metrics.transcriptTailMs === ms) return
  const prompts = spans.filter(t => t.speaker === 'assistant' && t.ms === question.ms)
  const end = prompts[0]?.endMs
  if (prompts.length !== 1 || !Number.isSafeInteger(end) || end <= question.ms || end > ms || ms - end > 5000) return
  if (state.gaps.some(g => g !== gap && g.endMs > question.ms && (g.ms < endMs || g.proposal ||
      g.speaker === 'user' && g.reason !== 'audio_uncommitted')) ||
      state.secondPass?.some(r => r !== whisper && r.endMs > end) ||
      state.gigaPass?.some(r => r !== giga && r.endMs > end) ||
      state.focusedPass?.some(r => r.text && r.endMs > end)) return
  return {
    value: null, draftRubles: value, ms, quote: giga.text.trim(), related: [{ ms: question.ms, quote: question.text }],
    audio: { method: 'gap', ms, endMs, context: { ms: whisper.ms, endMs: whisper.endMs },
      gap: { ms: gap.ms, endMs: gap.endMs } }
  }
}

// A recovered amount belongs to a review card only. Do not synthesise
// transcript lines, mark speech as reviewed or supply consent timestamps.
export function gapPrice(call: RecordedCall, own: string, anchors: string[]) {
  const state = call.transcriptState, m = call.metrics
  if (!call.recording || !state || state.complete || state.unplaced?.length || m.transcriptMissingTimestamps ||
      m.transcriptTransportLost || m.recordingClipped || m.sessionInterrupted || m.recording !== true ||
      m.transcriptDetectorFailed || state.local !== 'processed' || state.secondStatus !== 'processed' ||
      state.gigaStatus !== 'processed' || !anchors.includes(own)) return
  const matches = state.gaps.filter(missed).flatMap(g => readGap(call, g, own, anchors) ?? [])
  if (matches.length === 1) return matches[0]
}

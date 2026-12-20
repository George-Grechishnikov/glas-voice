import type { Call, ListeningSegment, PriceCandidate, Result } from '../shared.ts'
import { fieldRole } from '../field-roles.ts'
import { compareReadings, norm, numericText, tradeNumbers } from '../language/evidence.ts'
import { audioProof, isolatedTurn, overlaps } from '../language/turn-audio.ts'

type Range = Pick<ListeningSegment, 'ms' | 'endMs'>
type Accepts = (text: string) => boolean
type Recording = Pick<Call, 'metrics'|'transcript'|'transcriptState'> & Partial<Pick<Call, 'durationMs'>>

// A hint can survive an interrupted bot reply, but never a known loss of
// the incoming track, a reviewed gap, or two people speaking at once.
function audible(call: Recording, span: Range) {
  const { transcriptSpans, recordingInputHoles } = call.metrics
  if (!call.durationMs || !Number.isSafeInteger(span.ms) || !Number.isSafeInteger(span.endMs) || span.ms < 0 ||
      span.endMs > call.durationMs || span.endMs <= span.ms || span.endMs - span.ms > 12000) return false
  if (Array.isArray(recordingInputHoles) && recordingInputHoles.some(h => !h || overlaps(h, span))) return false
  if (Array.isArray(transcriptSpans) && transcriptSpans.some(t => t?.speaker === 'assistant' && overlaps(t, span))) return false
  if (call.transcript.some(l => (l.source || l.speaker === 'assistant') && l.ms >= span.ms && l.ms < span.endMs)) return false
  return !call.transcriptState?.gaps.some(g => overlaps(g, span) &&
    (g.speaker === 'user' || g.reason !== 'interrupted'))
}

// Require both heads of the same offline decoder to agree. They provide
// one reading, which still needs corroboration from Whisper.
function gigaMatches(call: Recording, span: Range, accepts: Accepts) {
  const rows = call.transcriptState?.gigaPass?.filter(g => overlaps(g, span)) ?? []
  return rows.length > 0 && rows.every(g => g.ms === span.ms && g.endMs === span.endMs &&
    accepts(g.raw) && accepts(g.text))
}

function integer(text: string, currency: boolean) {
  const pattern = currency ? /^\d+ (?:рублей|рубля|рубль|руб|₽)[.! ]*$/u : /^\d+[.! ]*$/u
  if (!pattern.test(numericText(text))) return
  const [n] = tradeNumbers(text)
  if (n && !n.shorthand && !n.superseded && Number.isSafeInteger(n.value) && n.value > 0) return n.value
}

// A split amount is considered only when the seller immediately repeats it
// as one complete number, after a unit question containing no suggested sum.
export function splitCandidate(call: Recording, index: number): PriceCandidate | undefined {
  const [high, low, question, repeat] = call.transcript.slice(index, index + 4)
  if (!repeat || high.speaker !== 'user' || low.speaker !== 'user' ||
      question.speaker !== 'assistant' || repeat.speaker !== 'user' ||
      [high, low, question, repeat].some(l => l.source)) return
  const words = norm(question.text)
  if (!/рубл\p{L}* (?:за|на) (?:одну )?тонну/u.test(words) || tradeNumbers(words).length ||
      /всего|парти|вместе|или|достав/u.test(words)) return
  const thousands = integer(high.text, false), remainder = integer(low.text, true)
  if (!thousands || thousands % 1000 !== 0 || !remainder || remainder >= 1000 || !integer(repeat.text, false)) return
  const rubles = thousands + remainder
  const a = isolatedTurn(call, high.ms)?.span, b = isolatedTurn(call, low.ms)?.span
  const next = isolatedTurn(call, repeat.ms)?.span
  if (!a || !b || !next || b.ms < a.endMs || b.ms - a.endMs > 250 ||
      b.endMs > question.ms || question.ms >= next.ms || next.ms - b.endMs > 10000) return
  const joined = { ms: a.ms, endMs: b.endMs }
  const matches = (s: string) => integer(s, false) === rubles
  if (!audible(call, joined) || !audible(call, next) ||
      !gigaMatches(call, a, s => integer(s, false) === thousands) ||
      !gigaMatches(call, b, s => integer(s, true) === remainder) ||
      !gigaMatches(call, next, matches) || !audioProof(call, repeat.ms, matches)) return
  return { kind: 'split', rubles, ...joined, relatedMs: [high.ms, low.ms, question.ms, repeat.ms] }
}

const uncertain = /(?:^|[^\p{L}])(?:не|нет|если|было|был|около|примерно|или|может|куплю|предлагали|до|от)(?!\p{L})|[?~±]/iu

// An incompatible currency in the stream is a hard veto for a CRM fact.
// A matching numeric value and denomination on both local decoders can
// point a reviewer to the exact clip without reinterpreting the stream.
function currency(call: Call): PriceCandidate[] {
  const hints: PriceCandidate[] = []
  for (const diff of compareReadings(call)) {
    if (diff.field !== 'price') continue
    const line = call.transcript.find(l => l.ms === diff.ms && l.speaker === 'user' && !l.source)
    if (!line || uncertain.test(line.text)) continue
    const prices = tradeNumbers(line.text).filter(n => n.role === 'price')
    const n = prices[0]
    if (prices.length !== 1 || n.unit !== 'incompatible' || n.basis !== 't' ||
        n.shorthand || n.superseded || n.value <= 0) continue
    const clip = diff.local
    if (!audible(call, clip) || !call.transcriptState?.secondPass?.some(r =>
      r.ms === clip.ms && r.endMs === clip.endMs && r.text === clip.text)) continue
    const accepts = (s: string) => {
      const values = tradeNumbers(s)
      return !uncertain.test(s) && values.length === 1 && values[0].unit === 'RUB/t' &&
        values[0].value === n.value && !values[0].superseded && !values[0].shorthand
    }
    if (!accepts(clip.text) || !gigaMatches(call, clip, accepts)) continue
    if (call.transcript.some(l => l.ms > line.ms && l.ms < clip.endMs)) continue
    hints.push({ kind: 'currency', rubles: n.value, ms: clip.ms, endMs: clip.endMs, relatedMs: [line.ms] })
  }
  return hints
}

function unresolved(call: Call, result: Result, hint: PriceCandidate) {
  const keys = call.schema?.fields.filter(f => fieldRole(f) === 'price').map(f => f.id) ?? ['price']
  if (!keys.length) return false
  const linked = call.analysis?.mentions.filter(m => keys.includes(m.field) && hint.relatedMs.includes(m.ms)) ?? []
  const ids = new Set(linked.flatMap(m => m.itemId ? [m.itemId] : []))
  if (ids.size > 1 || linked.some(m => m.status === 'replaced')) return false
  // Without an unambiguous link, avoid duplicating any recorded rate.
  const row = result.items.find(item => ids.has(item.itemId))
  return !(row ? [row] : result.items).some(item => item.amount?.basis === 'tonne' ||
    keys.some(k => item.fields[k]?.value != null || item.fields[k]?.draftRubles != null))
}

/** Suggestions for listening only. Never return Facts or modify a decision. */
export function priceCandidates(call: Call, result: Result): PriceCandidate[] {
  const s = call.transcriptState
  if (!call.recording || call.edited || result.refusal !== 'active' || result.conversationDeclined ||
      s?.secondStatus !== 'processed' || s.gigaStatus !== 'processed') return []
  const hints = currency(call)
  for (let i = 0; i + 3 < call.transcript.length; i++) {
    const hint = splitCandidate(call, i)
    if (hint) hints.push(hint)
  }
  return hints.filter(h => unresolved(call, result, h)).sort((a, b) => a.ms - b.ms)
}

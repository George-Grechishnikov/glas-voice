import { isolatedTurn } from '../language/turn-audio.ts'
import { recognitionConflicts, type Call, type Fact, type Mention, type Result } from '../shared.ts'
import type { EvidenceText } from './analysis-field.ts'
import { compareReadings, norm, numericText, tradeNumbers } from './analysis-language.ts'
import { cropStem, currentLot, sellerAnchors } from './analysis-lot.ts'
import { answerPrompt, statedRate } from './commercial.ts'
import { splitCandidate } from './price-candidates.ts'
import { answered, citation } from './recorded-reply.ts'

type Recording = EvidenceText & Partial<Pick<Call, 'durationMs'|'recording'>>

// Keep the last complete seller statement if the conversation cuts out
// during the next readback. A later complete number or a correction vetoes
// this recovery. The interrupted readback itself proves nothing.
function completeThroughEnd(call: Recording, at: number, value: number) {
  const tail = call.transcript.slice(at + 4)
  if (!tail.length) return true
  const [recap, cut] = tail
  if (tail.length !== 2 || recap.speaker !== 'assistant' || cut.speaker !== 'user' ||
      cut.source || recap.source || cut.ms !== call.metrics.transcriptTailMs ||
      !/рубл\p{L}* за тонну/iu.test(recap.text) || !recap.text.endsWith('?') ||
      !/^\d+[. ]*$/u.test(numericText(cut.text))) return false
  const spans = call.metrics.transcriptSpans
  if (!Array.isArray(spans) || !spans.some(t => t.speaker === 'user' && t.ms === cut.ms && t.endMs === call.durationMs)) return false
  // Truncation must leave an unfinished prefix of the same spoken amount.
  // A named unit, a different prefix or a complete repeat is unsafe.
  const numbers = tradeNumbers(cut.text)
  const n = numbers[0]
  if (numbers.length !== 1 || n.role !== 'other' || n.value <= 0 || !Number.isSafeInteger(n.value)) return false
  const trailing = String(n.value).match(/0+$/u)?.[0]
  return !!trailing && value > n.value && value - n.value < 10 ** trailing.length &&
    Math.floor(value / 1000) === Math.floor(n.value / 1000)
}

// Two parts separated by a short ASR boundary are not sufficient. Require
// both decoders to hear the same entire amount again on a different turn.
// The literal fragments and the conflicting stream remain in the journal.
// This observation can never accept terms or close a card autonomously.
export function splitRate(call: Recording, at: number, own: string, anchors: string[]): Fact | undefined {
  const state = call.transcriptState, lines = call.transcript
  if (!call.recording || state?.secondStatus !== 'processed' || state.gigaStatus !== 'processed' ||
      at < 1 || at + 3 >= lines.length || !currentLot(lines, at, own, anchors)) return
  const candidate = splitCandidate(call, at)
  if (!candidate || !completeThroughEnd(call, at, candidate.rubles)) return
  const [before, high, low, question, repeat] = lines.slice(at - 1, at + 4)
  if (!answered(call, at) || !answered(call, at + 3) || !currentLot(lines, at + 1, own, anchors) ||
      !currentLot(lines, at + 3, own, anchors) || !before.text.endsWith('?') ||
      !/за (?:одну )?тонну/iu.test(before.text) ||
      [before, question].some(l => /или |если |достав|предлаг|за (?:всю|партию|килограмм)|предлож|другая парти|порог|рынок|доллар|евро|валют|тенге|[€$]/u.test(norm(l.text))) ||
      recognitionConflicts(call).some(d => d.ms >= high.ms && d.ms <= repeat.ms) ||
      compareReadings(call).some(d => d.ms === high.ms || d.ms === low.ms)) return
  const span = isolatedTurn(call, repeat.ms)!.span
  const local = state.gigaPass?.find(g => g.ms === span.ms && g.endMs === span.endMs)
  const value = candidate.rubles
  if (!local || !statedRate('price', value, local.text, local.text, answerPrompt(question.text))) return
  return {
    value: null, draftRubles: value, ...citation(high), related: [low, question, repeat].map(citation),
    audio: { method: 'giga', ms: span.ms, endMs: span.endMs, clarification: 'split' }
  }
}

// This pass runs after the campaign rules. It can only annotate a review
// row, never move the contact, substitute a different price or book a call.
export function recoverSplitRate(call: Call, result: Result, mentions: Mention[]) {
  if (call.status !== 'answered' || !call.ended || call.edited || result.action !== 'manager_review' ||
      result.stageId !== 'offer' || result.refusal !== 'active' || result.callbackAt || result.conversationDeclined) return
  const names = result.items.map(item => cropStem(String(item.fields.culture?.value ?? '')))
  if (names.includes('') || new Set(names).size !== names.length) return
  const anchors = sellerAnchors(call.transcript, names)
  for (const [i, item] of result.items.entries()) {
    const row = item.fields
    if (!row.price || row.price.value != null || row.price.draftRubles != null || row.delivered_price?.value != null ||
        row.buyer_quote_request?.value || row.vat?.value != null || item.amount) continue
    const rates = mentions.filter(m => m.field === 'price' && m.itemId === item.itemId && m.status !== 'replaced')
    const candidates = rates.flatMap(m => {
      const at = call.transcript.findIndex(l => l.speaker === 'user' && l.ms === m.ms)
      const other = rates.find(r => r.ms === call.transcript[at + 1]?.ms)
      return other && at >= 0 ? splitRate(call, at, names[i], anchors) ?? [] : []
    })
    if (candidates.length === 1) row.price = candidates[0]
  }
}

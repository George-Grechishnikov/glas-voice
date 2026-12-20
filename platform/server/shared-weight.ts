import type { Fact } from '../shared.ts'
import { recognitionConflicts } from '../shared.ts'
import { isolatedTurn, overlaps } from '../language/turn-audio.ts'
import { cropMentions } from '../language/crops.ts'
import { compareReadings, norm, numericText, tradeNumbers } from './analysis-language.ts'
import type { EvidenceText } from './analysis-field.ts'
import { cropStem } from './analysis-lot.ts'

// Distinguish "each" from an aggregate of two lots. Neither decoder may
// supply a number missing from the seller's recorded answer. A previously
// missed distributive clause is usable only with two distinct decoders,
// a repeated weight AND the seller's explicit attribution to both crops.
export function sharedWeight(call: EvidenceText, anchors: string[]): Fact | undefined {
  const state = call.transcriptState, lines = call.transcript
  if (state?.gigaStatus !== 'processed' || state.local !== 'processed' || anchors.length !== 2 ||
      new Set(anchors).size !== 2 || !state.gigaPass?.length) return
  const both = (text: string) => {
    const crops = cropMentions(text)
    return crops.length === 2 && crops.every(c => anchors.includes(cropStem(c.word)))
  }
  const ids = lines.flatMap((l,i) => l.speaker === 'user' && !l.source &&
    /^(?:и того и другого|обоих|обеих|каждого|каждой|обоих видов)[.! ]*$/u.test(norm(l.text)) ? [i] : [])
  if (ids.length !== 1 || ids[0] < 5) return
  const at = ids[0]
  const [offer, ask, retry, weight, confirmation, attribution] = lines.slice(at - 5, at + 1)
  if (offer.speaker !== 'user' || ask.speaker !== 'assistant' || retry.speaker !== 'assistant' ||
      weight.speaker !== 'user' || confirmation.speaker !== 'assistant' ||
      [offer, ask, retry, weight, confirmation].some(l => l.source) ||
      !both(offer.text) || !both(ask.text) || !/сколько тонн|объем/iu.test(ask.text) ||
      /всего|совокуп|вместе|суммарно|или|(?:^| )не /iu.test(ask.text + ' ' + offer.text) ||
      !/повтор|еще раз|ещё раз|не расслыш/iu.test(retry.text) ||
      !/како\p{L}* (?:зерн|культур|парти)|какого именно/iu.test(confirmation.text) ||
      attribution.ms - ask.ms > 30000 || !isolatedTurn(call, weight.ms) || !isolatedTurn(call, attribution.ms)) return
  const nums = tradeNumbers(weight.text), qty = nums[0]
  if (nums.length !== 1 || qty.unit !== 't' || qty.value <= 0 || qty.superseded || qty.shorthand ||
      /примерно|около|всего|вместе|или|может|(?:^| )не |(?:^| )нет[ ,]|итого/iu.test(weight.text)) return
  const repeats = (s: string) => {
    const ns = tradeNumbers(s)
    return ns.length === 1 && ns[0].value === qty.value && ns[0].unit === 't' && !ns[0].superseded
  }
  if (!repeats(confirmation.text)) return
  const perCrop = (s: string) => /^по \d+(?:[.,]\d+)? тонн[аы]?[.! ]*$/u.test(numericText(s)) && repeats(s)
  const gaps = state.gaps.filter(g => g.speaker === 'user' && g.ms >= ask.ms && g.endMs <= retry.ms &&
    !g.reviewed && !g.acoustic && g.reason === 'empty_transcript' && g.proposalSource === 'segment' &&
    g.proposal && perCrop(g.proposal))
  if (gaps.length !== 1) return
  const gap = gaps[0]
  if (Array.isArray(call.metrics.recordingInputHoles) && call.metrics.recordingInputHoles.some(h => overlaps(h, gap))) return
  const readings = state.gigaPass.filter(r => r.ms === gap.ms && r.endMs === gap.endMs)
  const echo = state.gigaPass.filter(r => r.ms === weight.ms)
  if (!readings.length || !readings.every(r => perCrop(r.text) && perCrop(r.raw)) ||
      !echo.length || !echo.every(r => repeats(r.text) && repeats(r.raw))) return
  if (state.gaps.some(g => g !== gap && g.ms < attribution.ms && g.endMs > ask.ms &&
      (g.speaker === 'assistant' || g.proposal || !['empty_transcript','audio_uncommitted'].includes(g.reason))) ||
      [...compareReadings(call), ...recognitionConflicts(call)].some(d => d.ms >= offer.ms) ||
      lines.some((l,i) => l.speaker === 'user' && i !== at - 2 && (tradeNumbers(l.text).some(n => n.role === 'volume') ||
        i > at && /ошиб|поправ|неверно|не так|вместо|вместе|всего|объем|тонн/iu.test(l.text)))) return
  return { value: qty.value, quote: weight.text.trim(), ms: weight.ms,
    related: [offer, ask, confirmation, attribution].map(l => ({ ms: l.ms, quote: l.text })),
    audio: { ms: gap.ms, endMs: gap.endMs, method: 'giga' } }
}

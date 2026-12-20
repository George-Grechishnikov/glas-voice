import { cropMentions } from '../language/crops.ts'
import { recognitionConflicts, type Fact, type Line } from '../shared.ts'
import { quoted, type EvidenceText } from './analysis-field.ts'
import { compareReadings, norm, numericText, tradeNumbers } from './analysis-language.ts'
import { cropStem } from './analysis-lot.ts'

const split = (s: string) => s.split(/[,;]\s+(?:и\s+)?|\s+и\s+/iu).map(part => part.trim())
const revision = /(?:^|[^\p{L}])(?:нет|ошиб\p{L}*|перепут\p{L}*|неверно|неправильно|не так|исправ\p{L}*|поправ\p{L}*|забыл\p{L}*|вместо|точнее|вернее|на самом деле|не \d)(?!\p{L})/u

// Both lists must state the weights. Only a clipped spelling in the
// *original* transcription may be resolved. Never borrow a missing unit.
function row(text: string, kind: 'stream' | 'context' | 'recap') {
  const match = /^(\d+) (?:(тонн?[аы]?) )?(\p{L}+)[.! ]*$/u.exec(numericText(text))
  if (!match) return
  const [, amount, unit, word] = match
  const value = Number(amount)
  const [number] = tradeNumbers(text)
  if (!Number.isSafeInteger(value) || value <= 0 || !number || number.shorthand || number.value !== value ||
      (!unit && kind !== 'recap') || (unit && number.unit !== 't' && !(unit === 'тон' && kind === 'stream'))) return
  const [crop] = cropMentions(word)
  return { value, word, id: crop?.id, unit }
}

function clipped(short: string, full: string, anchors: string[]) {
  // At least three initial letters and the inflection must survive one
  // short internal omission. The prefix must identify one seller crop.
  if (short.length < 4 || full.length <= short.length || full.length > short.length + 2 ||
      anchors.filter(a => a.startsWith(short.slice(0, 3))).length !== 1) return false
  let common = 0
  while (common < short.length - 1 && short[common] === full[common]) common++
  return common >= 3 && full.endsWith(short.slice(common))
}

function agrees(original: string[], decoded: string, recap: string[], selected: number, own: string, anchors: string[]) {
  const alternatives = split(decoded)
  if (alternatives.length !== 2) return false
  const crops = new Set<number>()
  for (const [i, part] of original.entries()) {
    const source = row(part, 'stream'), heard = row(alternatives[i], 'context'), spoken = row(recap[i], 'recap')
    if (!source || !heard || !spoken || heard.id == null || heard.id !== spoken.id ||
        source.value !== heard.value || source.value !== spoken.value || !anchors.includes(cropStem(spoken.word))) return false
    crops.add(heard.id)
    if (i !== selected) {
      if (source.id !== heard.id || source.unit === 'тон') return false
      continue
    }
    if (source.id != null || cropStem(spoken.word) !== own || !clipped(source.word, heard.word, anchors)) return false
  }
  return crops.size === 2
}

function laterCorrection(words: string) {
  // A later clock for a callback is independent of the quoted weight.
  // Leave subsequent bare amounts to a person if their role is unclear.
  const text = norm(words).replace(/(?<!\d)(?:[01]?\d|2[0-3]):[0-5]\d(?!\d)/gu, ' ')
  if (revision.test(numericText(text)) ||
      /объем|(?<!\p{L})(?:вес|тонн?|килограмм)|партия другая|другая партия/u.test(text)) return true
  return tradeNumbers(text).some(n => n.role === 'other' || n.role === 'volume')
}

function offer(lines: Line[], at: number, own: string) {
  const prior = lines.slice(0, at).filter(l => l.speaker === 'user' && l.source !== 'local' &&
    cropMentions(l.text).some(c => cropStem(c.word) === own))
  if (prior.length !== 1) return
  const [source] = prior
  if (/(?:^|\s)(?:не|нет|только|кроме|продал[аи]?|покупа\p{L}*|купить|законч\p{L}*)(?!\p{L})/iu.test(source.text)) return
  const prompt = lines[lines.indexOf(source) - 1]
  if (/на продаж|в продаже|продаю|продаем|предлагаю|предлагаем/u.test(norm(source.text)) ||
      prompt?.speaker === 'assistant' && !prompt.source &&
      /на продаж|в продаже|продаете|готовы (?:продать|поставить)|предлагаете/u.test(norm(prompt.text))) return source
}

function weightRecap(spoken: string, original: string[]) {
  const [total, list, ...rest] = norm(spoken).split(/(?<=[.!?;])\s+/u)[0].split(':')
  const recap = list && split(list)
  const summary = /^(?:(?:ясно|понял[аи]?|хорошо|итак)[, ]+)?(?:всего|в сумме|суммарно) \d+ тонн[аы]?$/u
  if (!recap || recap.length !== 2 || rest.length || !summary.test(numericText(total))) return
  const amounts = tradeNumbers(total)
  if (amounts.length !== 1 || amounts[0].unit !== 't' || amounts[0].shorthand) return
  const weights = original.map(p => row(p, 'stream'))
  if (weights[0] && weights[1] && amounts[0].value === weights[0].value + weights[1].value) return recap
}

// The seller must have independently named this crop before the list.
// The recap must repeat BOTH entries in order and give the correct total.
// The assistant and the decoder are corroboration, never a new transcript.
export function listWeight(call: EvidenceText, fact: Fact, own: string, anchors: string[]): Fact | undefined {
  const state = call.transcriptState, spans = call.metrics.transcriptSpans
  if (typeof fact.value !== 'number' || fact.confirmedMs != null || !fact.quote || fact.ms == null ||
      !anchors.includes(own) || state?.secondStatus !== 'processed' || !Array.isArray(spans) ||
      state.unplaced?.length || call.metrics.transcriptMissingTimestamps || call.metrics.recordingClipped ||
      call.metrics.recording === false || call.metrics.transcriptTransportLost || call.metrics.sessionInterrupted) return
  const src = quoted(call, fact)
  if (!src || src.line.source || src.line.ms === call.metrics.transcriptTailMs) return
  const original = split(src.line.text), selected = original.indexOf(src.quote)
  if (original.length !== 2 || selected < 0 || row(src.quote, 'stream')?.value !== fact.value || cropMentions(src.quote).length) return

  const lines = call.transcript, next = lines[src.index + 1]
  const prior = offer(lines, src.index, own)
  if (!prior || next?.speaker !== 'assistant' || next.source || next.ms <= src.line.ms ||
      lines.some((line, i) => i > src.index && line.speaker === 'user' && laterCorrection(line.text)) ||
      state.gaps.some(g => g.speaker === 'user' && !g.reviewed && g.ms > src.line.ms &&
        g.proposal && laterCorrection(g.proposal))) return
  const recap = weightRecap(next.text, original)
  if (!recap) return

  const at = src.line.ms, reply = lines[src.index + 2]
  const end = spans.find(s => s?.speaker === 'user' && s.ms === at)?.endMs
  const readEnd = spans.find(s => s?.speaker === 'assistant' && s.ms === next.ms)?.endMs
  if (!Number.isSafeInteger(end) || end <= at || end > next.ms || !Number.isSafeInteger(readEnd) || readEnd <= next.ms ||
      reply && reply.ms + 300 < readEnd ||
      state.gaps.some(g => g.ms < readEnd && g.endMs > at && (g.ms < end || g.speaker === 'assistant' || g.proposal)) ||
      [...recognitionConflicts(call), ...compareReadings(call)].some(d => d.ms === at || d.ms === prior.ms)) return
  const overlap = (s: { ms: number, endMs: number }) => s.ms < end && s.endMs > at
  const holes = call.metrics.recordingInputHoles
  if (Array.isArray(holes) && holes.some(h => !h || overlap(h))) return
  const contexts = state.secondPass?.filter(overlap)
  if (contexts?.length !== 1) return
  const context = contexts[0]
  if (Math.abs(context.ms - at) > 1000 || Math.abs(context.endMs - end) > 1000 ||
      2 * (Math.min(context.endMs, end) - Math.max(context.ms, at)) < end - at ||
      spans.some(s => !s || (s.ms !== at || s.speaker !== 'user') && s.ms < context.endMs && s.endMs > context.ms) ||
      !agrees(original, context.text, recap, selected, own, anchors)) return
  // A silent isolated decode supplies no evidence either way. Any actual
  // competing reading must agree with the continuous recording.
  const focused = state.focusedPass?.filter(s => overlap(s) && s.text.trim()) ?? []
  if (focused.length && (state.focusedStatus !== 'processed' ||
      focused.some(r => r.ms !== at || r.endMs !== end || !agrees(original, r.text, recap, selected, own, anchors)))) return
  const { ms, endMs } = focused[0] ?? context
  return {
    value: fact.value, quote: src.quote, ms: at, readbackMs: next.ms,
    related: [prior, src.line].map(l => ({ ms: l.ms, quote: l.text })),
    audio: { ms, endMs, method: focused.length ? 'focused' : 'context' }
  }
}

import { overlaps } from '../language/turn-audio.ts'
import { recognitionConflicts, type AudioProof, type Fact, type Line } from '../shared.ts'
import type { EvidenceText } from './analysis-field.ts'
import { compareReadings, norm, numericText, tradeNumbers } from './analysis-language.ts'
import { currentLot, lotReference } from './analysis-lot.ts'
import { citation, recordedReply } from './recorded-reply.ts'

// Accept an explicit replacement in the same seller's next sentence.
// Never infer a correction from two consecutive figures alone.
const revision = /^(?:а )?(?:нет |поправка |ошиб(?:ся|лась) |исправляюсь |точнее |вернее )/u
const differentBasis = /друг\p{L}* парти|отдельн|втор\p{L}* парти|еще одн|всего|из них|вместе|достав|со склада и|предлаг|за всю|по всем|либо| или |продал[аи]? |куплю|[?]/u

function corrected(text: string, field: 'price' | 'volume', value: number) {
  const s = numericText(text).replace(/[,.!]+/gu, ' ').replace(/\s+/gu, ' ').trim()
  if (!revision.test(s)) return false
  const rest = s.replace(revision, '').replace(/^(?:забыл[аи]? |ошиб(?:ся|лась) )/u, '')
  // The unpunctuated acoustic head spells the genitive plural with
  // either one or two н. Only tolerate this spelling in a corroboration.
  const numbers = tradeNumbers(field === 'volume' ? text.replace(/\sтон(?=[.! ]*$)/iu, ' тонн') : text)
  const n = numbers[0]
  if (numbers.length !== 1 || n.value !== value || n.superseded || n.shorthand) return false
  return field === 'volume'
    ? n.unit === 't' && /^(?:(?:у меня|у нас|осталось|есть|объем) )*\d+ тонн?[аы]?$/u.test(rest)
    : n.unit === 'RUB/t' && /^(?:(?:цена|с места|самовывозом) )*\d+ (?:рублей|рубля|рубль|руб|₽) за тонну$/u.test(rest)
}

// Early recordings have no turn boundaries. Require one whole incoming
// audio segment, confirmed by both decoders and the original seller line.
// The measured segment supplies its own end time.
function archivalReading(call: EvidenceText, line: Line, accepts: (s: string) => boolean): AudioProof | undefined {
  const m = call.metrics, s = call.transcriptState
  if (!s || s.secondStatus !== 'processed' || s.gigaStatus !== 'processed' ||
      m.recording !== true || m.transcriptSpans != null || m.recordingClipped || m.transcriptTransportLost ||
      m.sessionInterrupted || m.transcriptMissingTimestamps || s.unplaced?.length ||
      !Array.isArray(m.recordingInputHoles) || recognitionConflicts(call).some(c => c.ms === line.ms) ||
      compareReadings(call).some(c => c.ms === line.ms)) return
  const parts = s.secondPass?.filter(r => Math.abs(r.ms - line.ms) <= 300 && accepts(r.text))
  if (parts?.length !== 1) return
  const clip = parts[0]
  const interval = { ms: Math.min(clip.ms, line.ms), endMs: clip.endMs }
  if (interval.ms < 0 || clip.endMs - clip.ms < 240 || clip.endMs - clip.ms > 8000 ||
      clip.endMs <= line.ms || clip.endMs > 181000 ||
      m.recordingInputHoles.some(h => overlaps(h, interval)) || s.gaps.some(g => overlaps(g, interval)) ||
      call.transcript.some(l => l !== line && interval.ms <= l.ms && l.ms < interval.endMs) ||
      s.secondPass?.some(r => r !== clip && overlaps(r, interval)) ||
      s.focusedPass?.some(r => r.text && overlaps(r, interval) && !accepts(r.text))) return
  const copies = s.gigaPass?.filter(r => overlaps(r, interval))
  const copy = copies?.[0]
  if (copies?.length !== 1 || !copy || copy.ms !== clip.ms || copy.endMs !== clip.endMs ||
      !accepts(copy.text) || !accepts(copy.raw)) return
  return { method: 'context', ms: clip.ms, endMs: clip.endMs }
}

export function sellerCorrection(call: EvidenceText, at: number, field: 'price' | 'volume',
  proof: Fact, own: string, anchors: string[]): Fact | undefined {
  const line = call.transcript[at], prior = call.transcript[at - 1]
  const value = proof.value
  if (!prior || prior.speaker !== 'user' || line.speaker !== 'user' || line.source || prior.source ||
      typeof value !== 'number' || value <= 0 || !Number.isSafeInteger(value) ||
      line.text.trim() !== proof.quote || call.metrics.transcriptTailMs === line.ms ||
      line.ms <= prior.ms || line.ms - prior.ms > 12000 || !anchors.includes(own) ||
      differentBasis.test(norm(prior.text)) ||
      !(lotReference(prior.text, undefined, own, anchors) ?? currentLot(call.transcript, at - 1, own, anchors)) ||
      !currentLot(call.transcript, at, own, anchors) ||
      call.transcriptState?.gaps.some(g => g.ms < line.ms && g.endMs > prior.ms)) return
  const before = tradeNumbers(prior.text).filter(n => n.role === field)
  if (before.length !== 1 || before[0].value === value || before[0].superseded || before[0].shorthand ||
      before[0].unit !== (field === 'price' ? 'RUB/t' : 't')) return
  const agrees = (text: string) => corrected(text, field, value)
  if (!agrees(line.text) || !tradeNumbers(line.text).some(n => n.unit === (field === 'price' ? 'RUB/t' : 't'))) return
  const audio = recordedReply(call, line, agrees) ?? archivalReading(call, line, agrees)
  if (audio) return { ...proof, audio: { ...audio, supersedesMs: prior.ms }, related: [citation(prior)] }
}

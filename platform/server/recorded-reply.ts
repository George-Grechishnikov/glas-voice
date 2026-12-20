import { audioProof, isolatedTurn, overlaps } from '../language/turn-audio.ts'
import { recognitionConflicts, type AudioProof, type Line } from '../shared.ts'
import type { EvidenceText } from './analysis-field.ts'
import { compareReadings } from './analysis-language.ts'

export const citation = (line: Line) => ({ ms: line.ms, quote: line.text })

// Context from a question is usable only if the caller heard it in full.
// In particular, do not borrow a unit from the unsaid end of a barge-in.
export function answered(call: EvidenceText, index: number) {
  const prompt = call.transcript[index - 1], reply = call.transcript[index]
  const spans = call.metrics.transcriptSpans
  if (!Array.isArray(spans) || prompt?.speaker !== 'assistant' || prompt.source ||
      reply?.speaker !== 'user' || reply.source || !isolatedTurn(call, reply.ms)) return false
  const played = spans.filter(s => s?.speaker === 'assistant' && s.ms === prompt.ms)
  const end = played[0]?.endMs
  return played.length === 1 && Number.isSafeInteger(end) && end > prompt.ms &&
    end <= reply.ms && reply.ms - end <= 5000 && !call.transcriptState?.gaps.some(g =>
      g.ms < reply.ms && g.endMs > prompt.ms && (g.speaker === 'assistant' || !!g.proposal))
}

// A replay corroborates what the seller said. Neither a model proposal nor
// the purchasing agent's recap is an independent reading of that reply.
export function recordedReply(call: EvidenceText, line: Line, accepts: (text: string) => boolean): AudioProof | undefined {
  const turn = isolatedTurn(call, line.ms), state = call.transcriptState
  if (line.speaker !== 'user' || line.source || !turn || !state || !accepts(line.text) ||
      recognitionConflicts(call).some(c => c.ms === line.ms) || compareReadings(call).some(c => c.ms === line.ms)) return
  const giga = state.gigaPass?.filter(g => overlaps(g, turn.span)) ?? []
  if (giga.length && state.gigaStatus !== 'processed') return
  if (giga.some(g => g.ms !== line.ms || g.endMs !== turn.span.endMs || !accepts(g.text) || !accepts(g.raw))) return
  const proof = audioProof(call, line.ms, accepts)
  if (proof) return proof
  if (call.giga && !call.gigaSpeechkit || giga.length !== 1 || state.gigaStatus !== 'processed' ||
      [...state.secondPass ?? [], ...state.focusedPass ?? []].some(g =>
        g.text.trim() && overlaps(g, turn.span) && !accepts(g.text))) return
  return { method: 'giga', ms: line.ms, endMs: turn.span.endMs }
}

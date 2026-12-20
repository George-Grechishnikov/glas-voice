import type { AudioProof, Call, ListeningSegment } from '../shared.ts'

type Session = Pick<Call, 'metrics' | 'transcript' | 'transcriptState'>
type Range = Pick<ListeningSegment, 'ms' | 'endMs'>

export function overlaps(a: Range, b: Range) {
  return a.ms < b.endMs && b.ms < a.endMs
}

// Do not reconstruct audio boundaries from the time of the next answer.
// An utterance needs its own validated interval on the incoming track.
export function isolatedTurn(call: Session, ms: number) {
  if (call.metrics.transcriptTransportLost) return
  return recordedTurn(call, ms)
}

function recordedTurn(call: Session, ms: number) {
  const { metrics: m, transcriptState: s } = call
  if (!s || s.unplaced?.length || m.transcriptMissingTimestamps || m.transcriptTailMs === ms ||
    m.recordingClipped || m.sessionInterrupted || m.recording === false ||
    !Array.isArray(m.transcriptSpans)) return
  const lines = call.transcript.filter(l => l.speaker === 'user' && l.ms === ms)
  if (lines.length !== 1 || lines[0].source) return
  const turns = m.transcriptSpans.filter(t => t?.speaker === 'user')
  const span = turns.find(t => t.ms === ms)
  if (!span || !Number.isSafeInteger(ms) || !Number.isSafeInteger(span.endMs) || ms < 0 ||
    span.endMs <= ms || span.endMs > 181000 || span.endMs - ms > 12000 ||
    turns.some(t => t !== span && overlaps(t, span)) ||
    s.gaps.some(g => g.speaker === 'user' && overlaps(g, span)) ||
    Array.isArray(m.recordingInputHoles) && m.recordingInputHoles.some(h => overlaps(h, span))) return
  return { span, turns }
}

// A long-context reading and a focused reading share one model. Treat
// these as cross-checks, never as two independent votes against a seller.
export function audioProof(call: Session, ms: number, accepts: (reading: string) => boolean): AudioProof | undefined {
  if (call.metrics.transcriptTransportLost) return
  return whisperProof(call, ms, accepts)
}

// An incomplete stream cannot certify a conversation. A self-contained
// measurement can still be heard in a clean, earlier part of the recording.
// Both offline decoders must agree on the same isolated caller turn.
export function recoveredMeasurement(call: Session, ms: number, agrees: (reading: string) => boolean) {
  const { metrics: m, transcriptState: s } = call
  if (!m.transcriptTransportLost || m.recording !== true || !Array.isArray(m.recordingInputHoles) ||
      m.transcriptDetectorFailed || s?.complete !== false || s.gigaStatus !== 'processed') return
  const turn = recordedTurn(call, ms)
  if (!turn || !turn.turns.some(t => t.ms >= turn.span.endMs)) return
  const copies = s.gigaPass?.filter(g => overlaps(g, turn.span))
  if (copies?.length !== 1 || copies[0].ms !== ms || copies[0].endMs !== turn.span.endMs ||
      !agrees(copies[0].raw) || !agrees(copies[0].text)) return
  const proof = whisperProof(call, ms, agrees)
  if (!proof || s.gaps.some(g => g.speaker === 'user' && overlaps(g, proof)) ||
      m.recordingInputHoles.some(h => overlaps(h, proof))) return
  return proof
}

function whisperProof(call: Session, ms: number, accepts: (reading: string) => boolean): AudioProof | undefined {
  const turn = recordedTurn(call, ms), state = call.transcriptState
  if (!turn || !state) return
  const { span, turns } = turn
  const relevant = (r: ListeningSegment) => r.text.trim() && overlaps(r, span)
  const focused = state.focusedPass?.filter(relevant) ?? []
  const context = state.secondPass?.filter(relevant) ?? []
  if (focused.some(r => r.ms !== ms || r.endMs !== span.endMs || !accepts(r.text)) ||
      context.length > 1 || context.some(r => !accepts(r.text))) return
  if (focused.length && state.focusedStatus === 'processed') return { method: 'focused', ms, endMs: span.endMs }
  const row = context[0]
  if (!row || state.secondStatus !== 'processed' || Math.abs(row.ms - ms) > 1000 ||
      Math.abs(span.endMs - row.endMs) > 1000 || turns.some(t => t !== span && overlaps(t, row)) ||
      2 * (Math.min(span.endMs, row.endMs) - Math.max(ms, row.ms)) < span.endMs - ms) return
  return { method: 'context', ms: row.ms, endMs: row.endMs }
}

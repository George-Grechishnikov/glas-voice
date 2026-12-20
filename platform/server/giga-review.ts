import { resolve } from 'node:path'
import { existsSync } from 'node:fs'
import type { Call, ListeningSegment, TranscriptState } from '../shared.ts'
import { overlaps } from '../language/turn-audio.ts'
import { gigaPass } from './asr-worker.ts'
import { callerTimeline } from './transcript.ts'
import { tradeNumbers } from './analysis-language.ts'

type Range = Pick<ListeningSegment, 'ms' | 'endMs'>
type Readings = NonNullable<TranscriptState['gigaPass']>
const limit = 16
const python = resolve(import.meta.dirname, '../../sip-lab/.runtime/gigaam/venv/bin/python')

// A clip outside a recorded turn is a review aid only. Never assign
// its words to a nearby seller or use it to create a callback.
export function supplementalWindows(call: Call, priority: Range[]) {
  const state = call.transcriptState
  if (!state) return []
  const turns = callerTimeline(call)
  const windows: Range[] = []
  const add = ({ ms, endMs }: Range) => {
    if (windows.length >= limit || !Number.isSafeInteger(ms) || !Number.isSafeInteger(endMs) ||
      ms < 0 || endMs > Math.min(181000, call.durationMs || 181000) || endMs - ms < 240 ||
      endMs - ms > 12000 || windows.some(w => overlaps(w, { ms, endMs })) ||
      state.gaps.some(g => g.speaker === 'user' && overlaps(g, { ms, endMs }) &&
        (g.reviewed || g.background || g.reason.startsWith('speaker_')))) return
    windows.push({ ms, endMs })
  }
  priority.forEach(add)
  const gaps = state.gaps.filter(g => g.speaker === 'user' && !g.reviewed && !g.acoustic && !g.background &&
    !g.reason.startsWith('speaker_') && !turns.some(t => overlaps(g, t)))
  // Include adjacent missed frames of the same original ASR clause,
  // provided the expanded window does not cover an accepted utterance.
  for (const gap of gaps) {
    const row = state.secondPass?.find(r => overlaps(gap, r) && !turns.some(t => overlaps(t, r)))
    if (row && tradeNumbers(row.text).length) add({ ms: Math.min(row.ms, gap.ms), endMs: Math.max(row.endMs, gap.endMs) })
    else if (gap.proposal && tradeNumbers(gap.proposal).length) add(gap)
  }
  for (const turn of turns) {
    const line = call.transcript.find(l => l.speaker === 'user' && l.ms === turn.ms && !l.source)
    if (line && (tradeNumbers(line.text).length || /цен|ндс|руб|тонн|склад|город|район|белок|протеин/iu.test(line.text))) add(turn)
  }
  gaps.sort((a,b) => (b.endMs - b.ms) - (a.endMs - a.ms)).filter(g => g.endMs - g.ms >= 700).forEach(add)
  // Legacy recordings can lack media timestamps for entire turns. Review
  // only explicit units on the caller track, never a duration
  // inferred from the next line, and never displace a disputed timed turn.
  if (!turns.length) for (const clip of state.secondPass ?? []) {
    const values = tradeNumbers(clip.text)
    if (values.length !== 1 || !['RUB/t', 't'].includes(values[0].unit) || values[0].value <= 0 ||
        values[0].shorthand || values[0].superseded || clip.text.includes('?')) continue
    if (call.transcript.some(l => (l.source || l.speaker === 'assistant') && l.ms >= clip.ms && l.ms < clip.endMs) ||
        state.gaps.some(g => g.acoustic && overlaps(g, clip))) continue
    add(clip)
  }
  return windows.sort((a,b) => a.ms - b.ms)
}

export async function independentPass(call: Call, file: string, priority: Range[], signal: AbortSignal) {
  const state = call.transcriptState
  if (!state || signal.aborted) return
  const windows = supplementalWindows(call, priority)
  if (!windows.length) return
  try {
    if (!existsSync(python) || !(await import('../../sip-lab/voice/gigaam.ts')).gigaamConfigured()) {
      state.gigaStatus ??= 'unavailable'
      return
    }
    const output = await gigaPass(python, file, signal, windows)
    const result: unknown = JSON.parse(output)
    if (!Array.isArray(result) || result.length !== windows.length) throw Error('partial_giga_review')
    const rows: Readings = windows.map((span,i) => {
      const row = result[i]
      if (!row || typeof row.text !== 'string' || typeof row.raw !== 'string' ||
          row.text.length > 4000 || row.raw.length > 4000) throw Error('invalid_giga_review')
      return { ...span, text: row.text.trim(), raw: row.raw.trim() }
    })
    signal.throwIfAborted()
    const previous = state.gigaPass ?? []
    const same = (l: Readings[number], r: Readings[number]) => l.ms === r.ms && l.endMs === r.endMs &&
      l.text === r.text && l.raw === r.raw
    state.gigaPass = [...previous, ...rows.filter(r => r.text && !previous.some(p => same(p, r)))]
    state.gigaStatus = 'processed'
  } catch {
    state.gigaStatus = 'failed'
  }
}

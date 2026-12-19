/** Voice samples are milliseconds. Use nearest-rank P90 on individual
 * responses, never the average of the percentiles for multiple calls. */
export function samples(raw: unknown): number[] {
  if (!Array.isArray(raw)) return []
  return raw.filter(value => typeof value === 'number' && Number.isFinite(value) && value >= 0)
}

export function distribution(values: readonly number[]) {
  const sorted = [...values].sort((a, b) => a - b)
  const n = sorted.length
  if (n === 0) return null
  const middle = Math.floor(n / 2)
  return {
    median: n % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2,
    p90: sorted[Math.ceil(0.9 * n) - 1],
    max: sorted[n - 1],
    n,
  }
}

type Observation = {
  ordinary: unknown, interruptions: unknown, handoffs: unknown,
  complete: boolean, issue: string | null
}
export function summarizeVoice(rows: Observation[]) {
  const ordinary = rows.flatMap(r => samples(r.ordinary))
  const interruptions = rows.flatMap(r => samples(r.interruptions))
  const stats = distribution(ordinary)
  return {
    calls: rows.length,
    unmeasuredCalls: rows.filter(r => !samples(r.ordinary).length).length,
    completeTranscripts: rows.filter(r => r.complete).length,
    speechkitFinalTimeouts: rows.filter(r => r.issue === 'stt_final_timeout').length,
    ordinaryMs: stats,
    within1500: ordinary.filter(t => t <= 1500).length,
    p90Within1500: stats ? stats.p90 <= 1500 : null,
    p90Within2000: stats ? stats.p90 <= 2000 : null,
    interruptionMs: distribution(interruptions),
    within500: interruptions.filter(t => t <= 500).length,
    localHandoffMs: distribution(rows.flatMap(r => samples(r.handoffs)))
  }
}

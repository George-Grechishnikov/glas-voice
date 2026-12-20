import type { AnalysisProgress, Call } from '../shared.ts'
import { ensure, now } from './domain.ts'

export type ReportProgress = (stage: AnalysisProgress['stage'], draftItems?: number) => void

export function progress(previous: AnalysisProgress | undefined, stage: AnalysisProgress['stage'], items = previous?.draftItems): AnalysisProgress {
  const updatedAt = now()
  return { stage, startedAt: previous?.startedAt ?? updatedAt, updatedAt,
    ...(items == null ? {} : { draftItems: items }) }
}

// Progress for a manual review is transient. Do not write it into a saved
// call or change the revision against which the new result is checked.
export class ReviewJobs {
  private readonly pending = new Map<string, AnalysisProgress>()

  get size() { return this.pending.size }
  has(callId: string) { return this.pending.has(callId) }

  annotate(calls: Pick<Call, 'id' | 'ended' | 'analysisProgress'>[]) {
    for (const call of calls) {
      const current = this.pending.get(call.id)
      if (current && call.ended) call.analysisProgress = { ...current }
    }
  }

  async run<T>(callId: string, task: (report: ReportProgress) => Promise<T>): Promise<T> {
    ensure(!this.pending.has(callId), 'Разбор уже идёт', 409)
    this.pending.set(callId, progress(undefined, 'recording'))
    try {
      return await task((stage, count) => {
        this.pending.set(callId, progress(this.pending.get(callId), stage, count))
      })
    } finally {
      this.pending.delete(callId)
    }
  }
}

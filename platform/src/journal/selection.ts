import type { Call } from '../../shared.ts'

export const journalScope = (campaignId: string, answeredOnly: boolean) =>
  campaignId + (answeredOnly ? '/answered' : '/all')

// Opening an evidence link is independent of editing the list. A linked call
// outside the current filters must never silently replace a matching row,
// affect a CSV export, or play the first recording with the wrong timecode.
export function journalSelection(
  calls: Call[], filtered: Call[], preferred: string, linked: string
) {
  const outside = linked && !filtered.some(call => call.id === linked)
    ? calls.find(call => call.id === linked)
    : undefined
  if (outside) return { call: outside, index: -1, outside: true }
  const selected = filtered.findIndex(call => call.id === (linked || preferred))
  const index = Math.max(0, selected)
  return { call: filtered[index], index, outside: false }
}

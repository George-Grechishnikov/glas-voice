import type { Call } from '../shared.ts'
import { dayInZone } from './filter-utils.ts'

export type CallDay = { date: string, calls: Call[], answered: number }

// Do calendar arithmetic on date keys. Consecutive local days are not
// necessarily separated by 24 elapsed hours at a DST boundary.
function offsetDate(date: string, days: number) {
  const stamp = new Date(date)
  stamp.setUTCDate(stamp.getUTCDate() + days)
  return stamp.toISOString().slice(0, 10)
}

export function indexDays(calls: Call[], zone: string) {
  const localDay = dayInZone(zone)
  const days = new Map<string, CallDay>()
  for (const call of calls) {
    const date = localDay(Date.parse(call.started))
    if (!date) continue
    let day = days.get(date)
    if (!day) {
      day = { date, calls: [], answered: 0 }
      days.set(date, day)
    }
    day.calls.push(call)
    if (call.status === 'answered') day.answered++
  }
  return { dates: [...days.keys()].sort(), days }
}

// Anchor at the most recent call in this campaign. Skip whole empty weeks
// when browsing older periods, without removing silent days from the plot.
export function weekWindow(index: ReturnType<typeof indexDays>, end?: string) {
  const { dates, days } = index
  const latest = dates.at(-1)
  if (!latest) return null
  // Anchor all periods on the same date so going back then forward is reversible.
  const weekEnd = (date: string) => {
    const daysAgo = (Date.parse(latest) - Date.parse(date)) / 86400000
    return offsetDate(latest, -7 * Math.floor(daysAgo / 7))
  }
  const anchor = end && dates.findLast(date => date <= end)
  const to = anchor ? weekEnd(anchor) : latest
  const from = offsetDate(to, -6)
  const earlier = dates.findLast(date => date < from)
  const later = dates.find(date => date > to)
  const week = Array.from({ length: 7 }, (_, i) => {
    const date = offsetDate(from, i)
    return days.get(date) ?? { date, calls: [], answered: 0 }
  })
  return { from, to, week, previous: earlier && weekEnd(earlier), next: later && weekEnd(later) }
}

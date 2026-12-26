import { searchKey } from './search-key.ts'

export const normalize = (v: unknown) => searchKey(v).replaceAll('ё', 'е')
export const phoneDigits = (v: string) => v.replace(/\D/g, '').replace(/^8(?=\d{10}$)/, '7')

// Compare ISO calendar dates, not elapsed 24-hour windows or browser dates.
export function dayInZone(zone: string) {
  const format = new Intl.DateTimeFormat('sv-SE', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' })
  return (ts: number) => Number.isFinite(ts) ? format.format(ts) : ''
}

export function recentDates(zone: string, days: number, now = Date.now()) {
  const to = dayInZone(zone)(now)
  const from = new Date(Date.parse(to) - (days - 1) * 86400000).toISOString().slice(0, 10)
  return { from, to }
}

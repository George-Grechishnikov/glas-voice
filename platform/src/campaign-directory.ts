import type { Campaign, State } from '../shared.ts'
import { activity } from './activity.ts'
import { normalize } from './filter-utils.ts'

export const scopes = {
  all: 'Все статусы', live: 'В работе', paused: 'На паузе', idle: 'Без активных звонков',
  draft: 'Есть черновик', review: 'На проверку', favorites: 'Избранные'
}
export const orders = {
  fresh: 'По активности', created: 'Сначала новые', name: 'По названию', review: 'Больше проверок'
}
export type DirectoryFilter = { search: string, scope: keyof typeof scopes, sort: keyof typeof orders }
export const initialDirectory: DirectoryFilter = { search: '', scope: 'all', sort: 'fresh' }

export function campaignIndex(s: Omit<State, 'phone'> & { phone: Pick<State['phone'], 'transport'> }) {
  const people = Map.groupBy(s.contacts, p => p.campaignId)
  const calls = Map.groupBy(s.calls, a => a.campaignId)
  return s.campaigns.map(c => {
    const records = calls.get(c.id) ?? []
    const contacts = people.get(c.id) ?? []
    const stats = activity(c, contacts, records, s.active)
    const archive = false
    const name = (c.version ? c.config.name : c.draft.name) || 'Без названия'
    const updated = records.reduce((stamp, call) => Math.max(stamp, Date.parse(call.started)), Date.parse(c.updated))
    const status = archive ? 'archive' : !c.version ? 'draft' : c.paused ? 'paused' : stats.live || stats.running ? 'live' : 'idle'
    return {
      id: c.id, name, status, updated, created: Date.parse(c.created), version: c.version,
      label: archive ? 'Архив тестов' : stats.label, archive, dirty: !archive && (!c.version || c.dirty),
      count: archive ? records.length : contacts.length, tried: stats.tried, review: stats.review,
      spoken: archive ? records.filter(call => call.status === 'answered').length : stats.spoken,
      items: stats.items, key: keywords(c)
    }
  })
}

function keywords(c: Campaign) {
  const versions = c.version && c.dirty ? [c.config, c.draft] : [c.version ? c.config : c.draft]
  return normalize(versions.flatMap(v => [v.name, v.manager, v.goal]).join(' '))
}

export function directoryRows(rows: ReturnType<typeof campaignIndex>, filter: DirectoryFilter, favorites: Set<string>) {
  const query = normalize(filter.search)
  const match = rows.filter(row => {
    if (!row.key.includes(query)) return false
    switch (filter.scope) {
      case 'all': return true
      case 'review': return row.review > 0
      case 'favorites': return favorites.has(row.id)
      case 'draft': return row.dirty
      default: return row.status === filter.scope
    }
  })
  return match.sort((a, b) => {
    switch (filter.sort) {
      case 'name': return a.name.localeCompare(b.name, 'ru', { numeric: true })
      case 'created': return b.created - a.created
      case 'review': return b.review - a.review || b.updated - a.updated
      case 'fresh': return Number(favorites.has(b.id)) - Number(favorites.has(a.id)) || b.updated - a.updated
    }
  })
}

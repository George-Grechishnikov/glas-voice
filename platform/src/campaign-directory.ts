import type { Campaign, State } from '../shared.ts'
import { blockedNumbers, workPlan } from '../work-plan.ts'
import { activity } from './activity.ts'
import { normalize } from './filter-utils.ts'

export const scopes = {
  all: 'Все статусы', live: 'В работе', paused: 'На паузе', idle: 'Без активных звонков',
  draft: 'Есть черновик', review: 'На проверку', manager: 'Нужен менеджер', favorites: 'Избранные'
}
export const orders = {
  fresh: 'По активности', created: 'Сначала новые', name: 'По названию', review: 'Больше проверок', urgent: 'Сначала срочные'
}
export type DirectoryFilter = { search: string, scope: keyof typeof scopes, sort: keyof typeof orders }
export const initialDirectory: DirectoryFilter = { search: '', scope: 'all', sort: 'fresh' }

export function campaignIndex(s: Omit<State, 'phone'> & { phone: Pick<State['phone'], 'transport'> }) {
  const bans = blockedNumbers(s.contacts, s.calls)
  const now = Date.now()
  const people = Map.groupBy(s.contacts, p => p.campaignId)
  const calls = Map.groupBy(s.calls, a => a.campaignId)
  return s.campaigns.map(c => {
    const records = calls.get(c.id) ?? []
    const contacts = people.get(c.id) ?? []
    const stats = activity(c, contacts, records, s.active)
    const tasks = workPlan(c, contacts, records, bans, now).filter(item => item.owner === 'manager')
    const name = (c.version ? c.config.name : c.draft.name) || 'Без названия'
    const updated = records.reduce((stamp, call) => Math.max(stamp, Date.parse(call.started)), Date.parse(c.updated))
    const status = !c.version ? 'draft' : c.paused ? 'paused' : stats.live || stats.running ? 'live' : 'idle'
    return {
      id: c.id, name, status, updated, created: Date.parse(c.created), version: c.version,
      label: stats.label, dirty: !c.version || c.dirty,
      count: contacts.length, tried: stats.tried, review: stats.review,
      spoken: stats.spoken,
      tasks: tasks.length, urgent: tasks.filter(t => t.priority <= 1).length,
      due: tasks[0]?.dueAt ?? '', priority: tasks[0]?.priority ?? Infinity,
      items: stats.items, key: keywords(c),
      fields: c.draft.fields.length, stages: c.draft.stages.length, rules: c.draft.rules.length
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
      case 'manager': return row.tasks > 0
      case 'review': return row.review > 0
      case 'favorites': return favorites.has(row.id)
      case 'draft': return row.dirty
      default: return row.status === filter.scope
    }
  })
  return match.sort((a, b) => {
    switch (filter.sort) {
      case 'urgent': return a.priority - b.priority || (a.due || '9999').localeCompare(b.due || '9999') ||
        b.tasks - a.tasks || b.updated - a.updated
      case 'name': return a.name.localeCompare(b.name, 'ru', { numeric: true })
      case 'created': return b.created - a.created
      case 'review': return b.review - a.review || b.updated - a.updated
      case 'fresh': return Number(favorites.has(b.id)) - Number(favorites.has(a.id)) || b.updated - a.updated
    }
  })
}

import { publicationIssues, sections } from './campaign-review.ts'
import { isCampaignVoice, type Campaign, type Config, type State } from '../shared.ts'
import { blockedNumbers, workPlan } from '../work-plan.ts'
import { activity, cardsFor } from './activity.ts'
import { normalize } from './filter-utils.ts'

export const scopes = {
  all: 'Все статусы', live: 'В работе', paused: 'На паузе', idle: 'Без активных звонков',
  draft: 'Есть черновик', review: 'Есть разборы', attention: 'Задачи менеджера', favorites: 'Избранные'
}
export const orders = {
  priority: 'По приоритету', fresh: 'По активности', created: 'Сначала новые', name: 'По названию', review: 'Больше разборов', urgent: 'Сначала срочные'
}
export type DirectoryFilter = { search: string, scope: keyof typeof scopes, sort: keyof typeof orders }
export const initialDirectory: DirectoryFilter = { search: '', scope: 'all', sort: 'priority' }

// Use the same checks as the publication dialog. A saved configuration
// can be complete while its connection is offline. Those are separate states.
export function draftSteps(config: Config) {
  const issues = publicationIssues({ ...config, name: config.name ?? '' })
  if (!isCampaignVoice(config.phone.voice) && !issues.some(i => i.area === 'phone')) {
    issues.push({ area: 'phone', message: 'Выберите голос менеджера.' })
  }
  return issues.map(issue => ({ ...issue, title: issue.area === 'phone' ? 'Телефония' : sections[issue.area] }))
}

export function campaignIndex(s: Omit<State, 'phone'> & { phone: Pick<State['phone'], 'transport'> }, now = Date.now()) {
  const bans = blockedNumbers(s.contacts, s.calls)
  const people = Map.groupBy(s.contacts, p => p.campaignId)
  const calls = Map.groupBy(s.calls, a => a.campaignId)
  return s.campaigns.map(c => {
    const records = calls.get(c.id) ?? []
    const contacts = people.get(c.id) ?? []
    const stats = activity(c, contacts, records, s.active)
    const tasks = workPlan(c, contacts, records, bans, now).filter(item => item.owner === 'manager')
    const name = (c.version ? c.config.name : c.draft.name)?.trim() || 'Без названия'
    const dirty = (!c.version || c.dirty)
    const steps = dirty ? draftSteps(c.draft) : []
    const recent = records.toSorted((a, b) => Date.parse(b.started) - Date.parse(a.started)).slice(0, 18)
    const updated = Math.max(Date.parse(c.updated), recent.length ? Date.parse(recent[0].started) : -Infinity)
    const zone = (c.version ? c.config : c.draft).phone.timezone
    const status = !c.version ? 'draft' : c.paused ? 'paused' : stats.live || stats.running ? 'live' : 'idle'
    return {
      lastCall: recent[0]?.started, zone,
      durations: recent.reverse().map(call => call.durationMs),
      id: c.id, name, status, updated, created: Date.parse(c.created), version: c.version,
      label: stats.label, dirty, steps,
      count: contacts.length, tried: stats.tried, review: stats.review,
      results: cardsFor(contacts, records).filter(card => card.result).length,
      spoken: stats.spoken, callCounts: stats.callCounts,
      next: tasks[0]?.kind === 'overdue' ? 'Пропущен перезвон' : tasks[0]?.reason, tasks: tasks.length, urgent: tasks.filter(t => t.priority <= 1).length,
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
  const words = normalize(filter.search).split(' ').filter(Boolean)
  const match = rows.filter(row => {
    if (!words.every(word => row.key.includes(word))) return false
    switch (filter.scope) {
      case 'all': return true
      case 'attention': return row.tasks > 0
      case 'review': return row.results > 0
      case 'favorites': return favorites.has(row.id)
      case 'draft': return row.dirty
      default: return row.status === filter.scope
    }
  })
  return match.sort((a, b) => {
    switch (filter.sort) {
      case 'priority':
        // Never hide a missed appointment behind a recent save. Stars
        // break ties within each group, even when campaigns have no calls.
        return Number(!!b.urgent) - Number(!!a.urgent) ||
          Number(!!b.tasks) - Number(!!a.tasks) ||
          Number(favorites.has(b.id)) - Number(favorites.has(a.id)) ||
          (a.due || '9999').localeCompare(b.due || '9999') || b.updated - a.updated
      case 'urgent': return a.priority - b.priority || (a.due || '9999').localeCompare(b.due || '9999') ||
        b.tasks - a.tasks || b.updated - a.updated
      case 'name': return a.name.localeCompare(b.name, 'ru', { numeric: true })
      case 'created': return b.created - a.created
      case 'review': return b.results - a.results || b.updated - a.updated
      case 'fresh': return b.updated - a.updated
    }
  })
}

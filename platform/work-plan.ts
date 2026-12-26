import { hasProvisionalFacts, type Call, type Campaign, type Contact } from './shared.ts'
import { manualStage, nextStep, permitted, workingAt } from './contact-state.ts'
export { blockedNumbers } from './contact-state.ts'

// Fixed descriptions keep personal data and transcript contents out of the
// integration feed. The plan is observational. No entry authorizes a call.
const reasons = {
  overdue: 'Время перезвона прошло. Выберите новое время',
  schedule: 'Проверьте дату и условия перезвона',
  time: 'Уточните время перезвона',
  conflict: 'Сверьте спорные значения по записи',
  review: 'Проверьте данные разговора',
  error: 'Проверьте результат последней попытки',
  stage: 'Выберите этап для карточки',
  analysis: 'Идёт обработка разговора',
  live: 'Разговор ещё не завершён',
  planned: 'План в очереди. Перед набором система проверит условия',
  paused: 'План на паузе вместе с кампанией',
  waiting: 'Контакт ожидает запуска кампании',
  draft: 'Ожидает публикации кампании',
  blocked: 'Номер исключён из обзвона',
  declined: 'Собеседник завершил разговор. Повтор снят',
  accepted: 'Карточка принята автоматически',
  done: 'Обработка завершена'
} as const
export type WorkItem = {
  id: string, kind: keyof typeof reasons, owner: 'manager' | 'system' | 'closed' | 'pending',
  contactId: string, callId?: string, dueAt?: string, reason: string, priority: number
}

function decide(c: Campaign, p: Contact, call: Call | undefined, banned: boolean, now: number): WorkItem {
  const r = p.result ?? call?.result
  const scheduled = p.scheduled ? Date.parse(p.scheduled) : NaN
  const due = Number.isFinite(scheduled) ? new Date(scheduled).toISOString() : undefined
  const item = (kind: WorkItem['kind'], owner: WorkItem['owner'], priority: number, dueAt?: string): WorkItem => ({
    id: [c.id, c.version, p.id, call?.id ?? '-', kind, dueAt ?? '-'].join('/'),
    kind, owner, priority, contactId: p.id, callId: call?.id, dueAt, reason: reasons[kind]
  })
  if (banned || (r && r.refusal !== 'active')) return item('blocked', 'closed', 9)
  if (call?.analysisProgress) return item('analysis', 'system', 5)
  if (p.status === 'dialing' || p.status === 'ringing' || (call && !call.ended && call.status === 'answered'))
    return item('live', 'system', 5)
  if (r?.conversationDeclined) return item('declined', 'closed', 9)
  if (!c.version) return item('draft', 'pending', 8)

  const action = nextStep(p, r)
  const { timezone, start, end } = c.config.phone
  if (p.scheduled) {
    const fixed = !!p.callbackJob || p.paused || !!p.planOverride ||
      action === 'schedule_date' || action === 'callback_evening'
    if (!due) return item('schedule', 'manager', 2)
    if (fixed && now >= scheduled + 60_000) return item('overdue', 'manager', 0, due)
    const stale = (p.callbackJob && (p.callbackJob.callId !== p.lastCallId || p.callbackJob.requestedAt !== p.scheduled || !!p.callbackJob.hold)) ||
      (p.retryJob && (p.retryJob.callId !== p.lastCallId || p.retryJob.scheduled !== p.scheduled))
    if (stale || !permitted(c, p) || (fixed && !workingAt(timezone, start, end, scheduled)))
      return item('schedule', 'manager', scheduled <= now + 15 * 60_000 ? 1 : 3, due)
    if (c.paused) return item('paused', 'pending', 7, due)
  }

  if (call?.analysis?.status === 'failed' || (call?.ended && call.status === 'answered' && !call.result && !r))
    return item('error', 'manager', 2, due)
  if (r && hasProvisionalFacts(r)) return item('conflict', 'manager', 2, due)
  if (manualStage(p)?.id === null) return item('stage', 'manager', 3, due)
  if (action === 'manager_review' || r?.action === 'manager_review') {
    const failed = ['busy', 'no_answer', 'failed', 'rejected'].includes(p.status)
    return item(failed ? 'error' : 'review', 'manager', 3, due)
  }
  if (due) return item('planned', 'system', 6, due)
  if (action === 'schedule_date' || action === 'callback_evening' || action === 'retry' || p.callbackJob || p.retryJob)
    return item('time', 'manager', 3)
  if (p.status === 'queued') return item('waiting', 'pending', 8)
  if (r?.acceptance?.card) return item('accepted', 'closed', 9)
  if (!r && p.status === 'answered') return item('error', 'manager', 2)
  return item('done', 'closed', 9)
}

// One current decision per contact. A subsequent snapshot can reveal the
// next issue once a higher-priority task is resolved, without stale jobs.
export function workPlan(campaign: Campaign, contacts: Contact[], calls: Call[], bans: ReadonlySet<string>, now: number) {
  const attempts = new Map(calls.filter(c => c.campaignId === campaign.id && c.source === 'platform').map(c => [c.id, c]))
  const items: WorkItem[] = []
  for (const contact of contacts) {
    if (contact.campaignId !== campaign.id) continue
    const call = contact.lastCallId ? attempts.get(contact.lastCallId) : undefined
    items.push(decide(campaign, contact, call?.contactId === contact.id ? call : undefined, bans.has(contact.phone), now))
  }
  return items.sort((a, b) => a.priority - b.priority || (a.dueAt ?? '9999').localeCompare(b.dueAt ?? '9999') || a.id.localeCompare(b.id))
}

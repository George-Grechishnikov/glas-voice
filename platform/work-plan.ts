import { fieldRole } from './field-roles.ts'
import { hasProvisionalFacts, provisionalFact, type Call, type Campaign, type Contact } from './shared.ts'
import { belongsToContact, manualStage, nextStep, permitted, workingAt } from './contact-state.ts'
export { blockedNumbers } from './contact-state.ts'

// Fixed descriptions keep personal data and transcript contents out of the
// integration feed. The plan is observational. No entry authorizes a call.
const reasons = {
  overdue: 'Время перезвона прошло. Выберите новое время',
  schedule: 'План приостановлен. Уточните условия перезвона',
  time: 'Уточните время перезвона',
  conflict: 'Разбор сохранён. Часть значений осталась в черновике',
  review: 'Разбор сохранён. Часть данных осталась неясной',
  error: 'Последняя попытка завершилась ошибкой',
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

function itemId(c: Campaign, p: Contact, kind: WorkItem['kind'], callId?: string, dueAt?: string) {
  return [c.id, c.version, p.id, callId ?? '-', kind, dueAt ?? '-'].join('/')
}

function decide(c: Campaign, p: Contact, call: Call | undefined, banned: boolean, now: number): WorkItem {
  const r = p.result ?? call?.result
  const scheduled = p.scheduled ? Date.parse(p.scheduled) : NaN
  const due = Number.isFinite(scheduled) ? new Date(scheduled).toISOString() : undefined
  const item = (kind: WorkItem['kind'], owner: WorkItem['owner'], priority: number, dueAt?: string): WorkItem => ({
    id: itemId(c, p, kind, call?.id, dueAt),
    kind, owner, priority, contactId: p.id, callId: call?.id, dueAt, reason: reasons[kind]
  })
  if (banned || (r && r.refusal !== 'active')) return item('blocked', 'closed', 9)
  if (call?.analysisProgress) return item('analysis', 'system', 5)
  if (p.status === 'dialing' || p.status === 'ringing' || (call && !call.ended && call.status === 'answered'))
    return item('live', 'system', 5)
  const manual = !!p.lastCallId && p.planOverride === p.lastCallId
  if (r?.conversationDeclined && !(manual && p.scheduled)) return item('declined', 'closed', 9)
  if (!c.version) return item('draft', 'pending', 8)

  const action = nextStep(p, r)
  const { timezone, start, end } = c.config.phone
  // A recorded request can survive a lost queue entry. It is evidence for
  // the manager, never an instruction to start or reinstate a job. A failed
  // follow-up may carry the previous call's result and must not revive it.
  if (!p.scheduled && !manual && call?.ended && call.status === 'answered' &&
      r?.callbackAt && call.result?.callbackAt === r.callbackAt &&
      call.result.evidence?.callback?.value === r.callbackAt && Number.isFinite(Date.parse(r.callbackAt))) {
    const at = Date.parse(r.callbackAt)
    const expired = now >= at + 60_000
    return { ...item(expired ? 'overdue' : 'schedule', 'manager',
      expired ? 0 : at <= now + 15 * 60_000 ? 1 : 3, new Date(at).toISOString()),
      reason: expired ? 'Время из разговора прошло. Проверьте пропущенный перезвон' :
        'Перезвон согласован, но в очереди нет даты. Проверьте запись' }
  }
  if (p.scheduled) {
    const held = p.paused && action !== 'retry' && !p.retryJob
    const fixed = !!p.callbackJob || held || manual ||
      action === 'schedule_date' || action === 'callback_evening'
    if (!due) return item('schedule', 'manager', 2)
    if (fixed && now >= scheduled + 60_000) return item('overdue', 'manager', 0, due)
    const stale = ((p.callbackJob || p.retryJob) && call?.version !== c.version) ||
      (p.callbackJob && (p.callbackJob.callId !== p.lastCallId || p.callbackJob.requestedAt !== p.scheduled || !!p.callbackJob.hold)) ||
      (p.retryJob && (p.retryJob.callId !== p.lastCallId || p.retryJob.scheduled !== p.scheduled))
    if (stale || !permitted(c, p) || (fixed && !workingAt(timezone, start, end, scheduled)))
      return item('schedule', 'manager', scheduled <= now + 15 * 60_000 ? 1 : 3, due)
  }

  if (call?.analysis?.status === 'failed')
    return { ...item('error', 'manager', 2, due), reason: 'Не удалось завершить разбор разговора' }
  if ((call?.ended && call.status === 'answered' && !call.result) || (!r && p.status === 'answered'))
    return { ...item('error', 'manager', 2, due), reason: 'Разговор завершён без результата разбора' }
  // A scheduling problem must survive an incomplete extraction. Conversely,
  // a valid retry or callback never becomes a manual review of CRM fields.
  if (!due && (action === 'schedule_date' || action === 'callback_evening' || action === 'retry' ||
      p.callbackJob || p.retryJob)) return item('time', 'manager', 3)
  const fields = call?.schema?.fields ?? c.config.fields
  if (!due && !manual && call?.status === 'answered' && r && (r.callbackAt ||
      r.evidence?.callback?.quote || fields.some(f => fieldRole(f) === 'callback_words' &&
        r.fields[f.id]?.value && !provisionalFact(r.fields[f.id]))))
    return item('time', 'manager', 3)
  if (manualStage(p)?.id === null) return item('stage', 'manager', 3, due)
  if (!due && (p.status === 'failed' || p.status === 'rejected')) return item('error', 'manager', 2)
  if (!due && !manual && (p.status === 'busy' || p.status === 'no_answer') && action === 'manager_review')
    return { ...item('time', 'manager', 3), reason: 'Нет ответа. Решите, нужен ли повторный звонок' }

  // manager_review also describes missing commercial facts. Only an
  // explicit request for a quote, or a rule deliberately routing a case
  // to the manager, requires a business decision.
  const request = fields.find(f => fieldRole(f) === 'buyer_quote_request')
  if (request && r?.items.some(it => {
    const fact = it.fields[request.id]
    return typeof fact?.value === 'string' && fact.value.trim() && !provisionalFact(fact)
  })) return { ...item('review', 'manager', 3, due), reason: 'Продавец просит назвать нашу цену. Подготовьте предложение' }
  if (r?.action === 'manager_review' && call?.version === c.version && c.config.rules.some(rule =>
    rule.action === 'manager_review' && !(rule.id === 'check_price' && rule.field === 'price' && rule.op === 'empty') &&
    r.reason === 'Правило ' + rule.id))
    return { ...item('review', 'manager', 3, due), reason: 'По правилу кампании нужно решение менеджера' }

  if (due && c.paused) return item('paused', 'pending', 7, due)
  if (due) return item('planned', 'system', 6, due)
  if (p.status === 'queued') return item('waiting', 'pending', 8)
  if (!r) return item('done', 'closed', 9)
  if (hasProvisionalFacts(r)) return item('conflict', 'closed', 9)
  if (r.acceptance?.card) return item('accepted', 'closed', 9)
  const populated = [r, ...r.items].some(row => Object.values(row.fields).some(f =>
    f.value != null && (typeof f.value !== 'string' || f.value.trim())))
  if (!populated) return { ...item('review', 'closed', 9), reason: 'Разбор завершён. Значений для полей CRM нет' }
  if (r.action === 'manager_review' && r.items.some(it => r.acceptance?.terms.includes(it.itemId)))
    return { ...item('review', 'closed', 9), reason: 'Есть принятые условия по позициям. Остальные данные неполные' }
  if (r.action === 'manager_review') return item('review', 'closed', 9)
  return { ...item('done', 'closed', 9), reason: 'Результат разговора сохранён в CRM' }
}

// One current decision per contact. A subsequent snapshot can reveal the
// next issue once a higher-priority task is resolved, without stale jobs.
export function workPlan(campaign: Campaign, contacts: Contact[], calls: Call[], bans: ReadonlySet<string>, now: number) {
  const attempts = new Map(calls.map(c => [c.id, c]))
  const history = new Map<string, Call[]>()
  for (const call of calls) {
    if (call.campaignId !== campaign.id || call.source !== 'platform' || !call.contactId || !call.result) continue
    const bucket = history.get(call.contactId) ?? []
    bucket.push(call)
    history.set(call.contactId, bucket)
  }
  const items: WorkItem[] = []
  for (const contact of contacts) {
    if (contact.campaignId !== campaign.id) continue
    const candidate = contact.lastCallId ? attempts.get(contact.lastCallId) : undefined
    const attempt = candidate && belongsToContact(candidate, contact) ? candidate : undefined
    const own = history.get(contact.id)?.filter(c => c.phone === contact.phone) ?? []
    // A number-wide stop still applies across campaigns. The link, however,
    // must be the local proof of refusal, never an unrelated recent attempt.
    const refusal = own.filter(c => c.result?.refusal !== 'active').sort((a, b) =>
      Number(b.result?.refusal === 'refused_do_not_call') - Number(a.result?.refusal === 'refused_do_not_call') ||
      b.started.localeCompare(a.started))[0]
    if (bans.has(contact.phone) || refusal || contact.result && contact.result.refusal !== 'active') {
      items.push(decide(campaign, contact, refusal, true, now))
      continue
    }
    if (candidate && !attempt) {
      items.push({ id: itemId(campaign, contact, 'error'), contactId: contact.id,
        kind: 'error', owner: 'manager', priority: 1, reason: 'Проверьте привязку последнего звонка к контакту' })
      continue
    }
    const item = decide(campaign, contact, attempt, false, now)
    // A technical attempt can preserve the previous conversation in CRM.
    // Only point to a transcript when its result is the one under review.
    if (['review', 'conflict', 'accepted', 'done'].includes(item.kind) && contact.result && contact.result !== attempt?.result) {
      const signature = JSON.stringify(contact.result)
      const source = own.filter(a => JSON.stringify(a.result) === signature).sort((a, b) => b.started.localeCompare(a.started))[0]
      item.callId = source?.id
      item.id = itemId(campaign, contact, item.kind, item.callId, item.dueAt)
    }
    items.push(item)
  }
  return items.sort((a, b) => a.priority - b.priority || (a.dueAt ?? '9999').localeCompare(b.dueAt ?? '9999') || a.id.localeCompare(b.id))
}

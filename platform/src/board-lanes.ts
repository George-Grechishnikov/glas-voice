import { nextStep, type Card } from './activity.ts'
import type { queueState } from './queue.ts'

// A projection of the recorded outcome, never an instruction to dial or
// reschedule. Stage overrides and pending jobs remain in their own models.
export const outcomes = [
  { id: 'accepted', label: 'Условия получены', description: 'Есть хотя бы одна партия с подтверждёнными условиями или принята вся карточка.' },
  { id: 'lots', label: 'Есть позиции', description: 'Товар найден. Полные условия по партии пока не подтверждены.' },
  { id: 'callback', label: 'Перезвон', description: 'Есть запрос на повторный звонок или приостановленный план.' },
  { id: 'queued', label: 'В очереди', description: 'Система ждёт времени звонка или готовности линии.' },
  { id: 'active', label: 'В работе', description: 'Идёт вызов или анализ разговора.' },
  { id: 'declined', label: 'Отказ от разговора', description: 'Автоповтор снят. Постоянного запрета нет.' },
  { id: 'blocked', label: 'Не звонить', description: 'Номер исключён из обзвона.' },
  { id: 'done', label: 'Завершено', description: 'Сценарий завершён без товарных позиций.' },
  { id: 'empty', label: 'Без позиций', description: 'В карточке пока нет предложения. Причина указана в результате звонка.' }
] as const

export type Outcome = typeof outcomes[number]['id']

export function boardOutcome(card: Card, plan: ReturnType<typeof queueState> | undefined, blocked: boolean): Outcome {
  const { contact, result } = card
  if (blocked || plan?.mode === 'blocked' || result && result.refusal !== 'active') return 'blocked'
  const attempt = card.attempt ?? card.call
  if (plan?.mode === 'dialing' || contact?.status === 'dialing' || contact?.status === 'ringing' ||
    attempt?.analysisProgress || attempt && !attempt.ended && attempt.status === 'answered') return 'active'
  if (result?.conversationDeclined) return 'declined'
  if (plan?.mode === 'waiting') return 'queued'
  if (contact) {
    const step = nextStep(contact, result)
    if (contact.scheduled || contact.callbackJob || contact.retryJob ||
      step === 'schedule_date' || step === 'callback_evening' || step === 'retry') return 'callback'
  }
  // A filter can hide the only accepted item of a partially accepted offer.
  if (result?.acceptance?.card || result?.items.some(item => result.acceptance?.terms.includes(item.itemId))) return 'accepted'
  if (result?.items.length) return 'lots'
  return result?.action === 'complete' ? 'done' : 'empty'
}

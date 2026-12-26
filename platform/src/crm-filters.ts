import { provisionalFact, type CallStatus, type Campaign, type Field, type Item } from '../shared.ts'
import { needsReview, nextStep, stageId, type Card } from './activity.ts'
import { declaredTax } from '../language/tax.ts'
import { fieldRole } from '../field-roles.ts'
import { cell, factText, indicators, rowsFor } from './position-data.ts'
import { fieldIndex, itemFact } from './position-fields.ts'
import { refusalText, source, stageLabel, stepLabel, type ProjectedCard } from './position-export.ts'
import { dayInZone, normalize, phoneDigits } from './filter-utils.ts'

export const callLabels: Record<CallStatus, string> = {
  queued: 'В очереди', dialing: 'Набор', ringing: 'Вызов', answered: 'Ответили',
  busy: 'Занято', no_answer: 'Нет ответа', rejected: 'Вызов отклонён', failed: 'Ошибка'
}
export const resultLabels = {
  review: 'Требует проверки', accepted: 'Карточка принята автоматически', planned: 'Назначен перезвон',
  requested: 'Попросили перезвонить', complete: 'Завершено', retry: 'Повторная попытка',
  declined: 'Отказ от разговора', refused_non_target: 'Нецелевой контакт',
  refused_do_not_call: 'Не звонить', unanswered: 'Без разговора'
}
export const sortLabels = {
  latest: 'Сначала новые', earliest: 'Сначала старые', company: 'Контакт А → Я',
  scheduled: 'Ближайший перезвон', items: 'Больше позиций', attempts: 'Больше попыток',
  priceLow: 'Мин. цена с места ↑', priceHigh: 'Макс. цена с места ↓'
}
export const conditionLabels = {
  saved: 'Заполнено', missing: 'Не сохранено', draft: 'Черновик',
  included: 'НДС включён', excluded: 'НДС не включён',
  contains: 'Содержит', equals: 'Равно', range: 'Диапазон'
}
export type Condition = {
  field: string, mode: keyof typeof conditionLabels, value: string, upper: string
}
export type Filters = {
  query: string, stage: string, status: CallStatus | '', outcome: keyof typeof resultLabels | '',
  from: string, to: string, recent?: 1 | 7 | 30, sort: keyof typeof sortLabels, conditions: Condition[]
}

export const initialFilters: Filters = {
  query: '', stage: '', status: '', outcome: '', from: '', to: '', sort: 'latest', conditions: []
}

export function filterCount(f: Filters) {
  return [f.stage, f.outcome, f.status, f.from || f.to].filter(Boolean).length + f.conditions.length
}

function numberValue(value: string) {
  const raw = value.trim()
  if (!/^[-+]?(?:(?:\d+|\d{1,3}(?:[ \u00a0\u202f]\d{3})+)(?:[.,]\d*)?|[.,]\d+)$/u.test(raw)) return NaN
  return Number(raw.replace(/\s/gu, '').replace(',', '.'))
}

export function conditionProblem(c: Condition) {
  const { mode, value, upper } = c
  if (mode !== 'range' && upper || !['range', 'contains', 'equals'].includes(mode) && value) return 'Проверьте тип условия.'
  if (mode === 'range') {
    const min = numberValue(value), max = numberValue(upper)
    if ((value.trim() && !Number.isFinite(min)) || (upper.trim() && !Number.isFinite(max))) return 'Укажите число.'
    if (min > max) return 'Нижняя граница больше верхней.'
  }
  return mode === 'equals' && !value.trim() ? 'Укажите значение.' : ''
}

const latest = (c: Card) => c.attempt?.started ?? c.call?.started
const nameOrder = new Intl.Collator('ru', { numeric: true, sensitivity: 'base' })
// Compare only saved ex-works rates for the matching positions. Keep each
// call together so its shared notes and evidence are exported just once.
function byPrice(cards: ProjectedCard[], campaign: Campaign, direction: 1 | -1) {
  return cards.map(card => {
    const { result, call } = card
    const schema = call?.schema?.fields ?? campaign.config.fields
    const ranked = (result?.items ?? []).map(item => {
      const fact = itemFact(item, schema, 'price')
      const rank = fact && typeof fact.value === 'number' && Number.isFinite(fact.value) &&
        fact.value > 0 && !provisionalFact(fact) ? direction * fact.value : Infinity
      return { item, rank }
    }).sort((a, b) => a.rank - b.rank)
    const rank = ranked[0]?.rank ?? Infinity
    if (!result || ranked.every(({ item }, i) => result.items[i] === item)) return { rank, card }
    const items = ranked.map(entry => entry.item)
    return { rank, card: { ...card, originalResult: card.originalResult ?? result, result: { ...result, items } } }
  }).sort((a, b) => a.rank - b.rank).map(entry => entry.card)
}

function orderBy(sort: Exclude<Filters['sort'], 'priceLow' | 'priceHigh'>) {
  const time = (v?: string | null) => v && Number.isFinite(Date.parse(v)) ? Date.parse(v) : Infinity
  return (a: Card, b: Card) => {
    switch (sort) {
      case 'company': return nameOrder.compare(a.company || a.phone, b.company || b.phone)
      case 'scheduled': return time(a.contact?.scheduled) - time(b.contact?.scheduled) || 0
      case 'attempts': return (b.contact?.attempts ?? 0) - (a.contact?.attempts ?? 0)
      case 'items': return (b.result?.items.length ?? 0) - (a.result?.items.length ?? 0)
      case 'earliest': return time(latest(a)) - time(latest(b)) || 0
      case 'latest': return (Date.parse(latest(b) ?? '') || 0) - (Date.parse(latest(a) ?? '') || 0)
    }
  }
}

function outcomeMatches(c: Card, outcome: Filters['outcome']) {
  const { result, contact } = c
  switch (outcome) {
    case 'review': return needsReview(c)
    case 'accepted': return !!result?.acceptance?.card
    case 'requested': return !!result?.callbackAt
    case 'planned': return !!contact?.scheduled
    case 'unanswered': return !result
    case 'declined': return !!result?.conversationDeclined
    case 'complete': case 'retry': return nextStep(contact, result) === outcome
    case 'refused_non_target': case 'refused_do_not_call': return result?.refusal === outcome
    case '': return true
  }
}

export const taxField = (field: Field) => ['vat', 'floor_vat', 'delivered_vat'].includes(fieldRole(field) ?? '')

export const modes: Record<Field['type'], Condition['mode'][]> = {
  number: ['range'], text: ['contains', 'equals'], boolean: ['equals'], enum: ['equals'],
  date: ['equals'], datetime: ['contains', 'equals']
}

export function operatorsFor(field?: Field) {
  const choices: Condition['mode'][] = []
  if (field && taxField(field)) choices.push('included', 'excluded')
  if (field) choices.push(...modes[field.type], 'saved', 'missing', 'draft')
  return choices
}

export function fieldProblem(c: Condition, field?: Field) {
  if (!field) return 'Поле больше недоступно. Уберите условие.'
  if (!operatorsFor(field).includes(c.mode)) return 'Выберите подходящее условие.'
  if (c.mode !== 'equals' || !c.value.trim()) return conditionProblem(c)
  if (field.type === 'enum' && !field.options?.includes(c.value) ||
      field.type === 'boolean' && !['Да', 'Нет'].includes(c.value)) return 'Значение больше недоступно. Выберите другое.'
  if (field.type === 'date' && (!/^\d{4}-\d\d-\d\d$/u.test(c.value) ||
      !Number.isFinite(Date.parse(c.value)) || new Date(c.value).toISOString().slice(0, 10) !== c.value)) return 'Укажите дату.'
  return conditionProblem(c)
}

const exact = (text: string) => text.trim().toLocaleLowerCase('ru').replace(/\s+/gu, ' ')

function matchesFact(c: Condition, field: Field, card: Card, item: Item | null) {
  if (field.scope === 'item' && !item) return false
  const fact = cell(card.result, item, field)
  const saved = fact.value != null && !provisionalFact(fact) && String(fact.value).trim() !== ''
  if (c.mode === 'missing') return !saved
  if (!saved || fact.value == null) return false
  switch (c.mode) {
    case 'saved': return true
    case 'included': case 'excluded': return taxField(field) &&
      typeof fact.value === 'string' && declaredTax(fact.value) === (c.mode === 'included')
    case 'range': return typeof fact.value === 'number' &&
      (!c.value.trim() || fact.value >= numberValue(c.value)) &&
      (!c.upper.trim() || fact.value <= numberValue(c.upper))
    case 'contains': return normalize(factText(field, fact.value)).includes(normalize(c.value))
    case 'equals':
      if (field.type === 'enum') return fact.value === c.value
      if (field.type === 'boolean') return fact.value === (c.value === 'Да')
      return exact(String(fact.value)) === exact(c.value)
    case 'draft': return false // Requires the original row's evidence, handled below.
  }
}

function matchesContact(card: Card, campaign: Campaign, query: string) {
  const { result, contact, company, phone } = card
  const digits = phoneDigits(query)
  if (digits && /^[+\d\s().-]+$/u.test(query) && phoneDigits(phone).includes(digits)) return true
  return [company, phone, contact?.managerNote, stageLabel(campaign, result, contact), stepLabel(card), result?.reason,
    source(result?.evidence?.refusal ?? result?.evidence?.declined),
    result?.conversationDeclined ? 'Отказ от разговора' : result && refusalText[result.refusal]]
    .some(x => normalize(x).includes(query))
}

// Keep the original result for evidence lookup and correction. Filtering a
// multi-item call down to one row must never assign unbound remarks to it.
function selectItems(card: Card, campaign: Campaign, conditions: Condition[], query: string): ProjectedCard | undefined {
  const { result, call } = card
  const searchRows = query && !matchesContact(card, campaign, query)
  if (!conditions.length && !searchRows) return card
  const schema = call?.schema?.fields ?? campaign.config.fields
  const byColumn = fieldIndex(schema)
  if (conditions.some(c => fieldProblem(c, byColumn.get(c.field)))) return
  const matches = rowsFor(result).filter(item => {
    let readings: ReturnType<typeof indicators> | undefined
    const read = () => readings ??= indicators(result, call, item, schema)
    for (const condition of conditions) {
      const field = byColumn.get(condition.field)
      if (!field) return false
      if (condition.mode === 'draft') {
        if (!read().some(row => row.field === field && row.kind === 'check')) return false
      } else if (!matchesFact(condition, field, card, item)) return false
    }
    return !searchRows || read().some(row => row.kind !== 'empty' &&
      [row.label, row.text, ...row.clips.map(clip => clip.text)].some(v => normalize(v).includes(query)))
  })
  if (!matches.length) return
  if (!result || matches.length === result.items.length || !result.items.length) return card
  const items = matches.filter((item): item is Item => !!item)
  const acceptance = result.acceptance
  const projected = { ...result, items }
  if (acceptance) projected.acceptance = { ...acceptance, terms: acceptance.terms.filter(id => items.some(item => item.itemId === id)) }
  return { ...card, originalResult: result, result: projected }
}

export function filterCards(cards: Card[], campaign: Campaign, filters: Filters): ProjectedCard[] {
  const { query, status, stage, outcome, from, to, conditions, sort } = filters
  if ((from && to && from > to) || conditions.some(conditionProblem)) return []
  const needle = normalize(query)
  const day = from || to ? dayInZone(campaign.config.phone.timezone) : null
  const selected: ProjectedCard[] = []
  for (const card of cards) {
    if (status && (card.contact?.status ?? card.attempt?.status ?? card.call?.status) !== status) continue
    if (stage) {
      const id = stageId(card.contact, card.result)
      const lane = campaign.config.stages.some(s => s.id === id) ? id : ':missing'
      if (lane !== stage) continue
    }
    if (!outcomeMatches(card, outcome)) continue
    if (day) {
      const at = day(Date.parse(latest(card) ?? ''))
      if (!at || (from && at < from) || (to && at > to)) continue
    }
    const match = selectItems(card, campaign, conditions, needle)
    if (match) selected.push(match)
  }
  if (sort === 'priceLow' || sort === 'priceHigh') return byPrice(selected, campaign, sort === 'priceLow' ? 1 : -1)
  return selected.sort(orderBy(sort))
}

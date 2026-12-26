import type { Action, Config, Field, Rule } from '../shared.ts'
import { allowsComparison, logicalValue, numericLimit } from '../field-rules.ts'
import { fieldRole } from '../field-roles.ts'
import { norm } from '../language/evidence.ts'
import { earlierMatch, needsValue, ruleIssue } from './editor-model.ts'

export const names: Record<Action, string> = {
  complete: 'Завершить', manager_review: 'Передать менеджеру', schedule_date: 'Перезвонить по дате',
  retry: 'Повторить звонок', callback_evening: 'Перезвонить вечером'
}
export const ops: Record<Rule['op'], string> = {
  empty: 'Не заполнено', filled: 'Заполнено', eq: 'Равно', gt: 'Больше', lt: 'Меньше'
}

// Keep a comparison incomplete when switching away from a number. Silently
// changing it to "empty" would publish a valid rule with the opposite effect.
export function switchField(field: Field, op: Rule['op']): Partial<Rule> {
  return { field: field.id, op: allowsComparison(field, op) ? op : 'eq', value: '' }
}

export function conditionLabel(field: Field | undefined, rule: Rule) {
  const label = field?.label.trim() || 'Без поля'
  if (!needsValue(rule.op)) return 'Поле «' + label + '» ' + (rule.op === 'empty' ? 'не заполнено' : 'заполнено')
  const bool = field?.type === 'boolean' ? logicalValue(rule.value) : undefined
  const value = bool == null ? rule.value.trim() : bool ? 'Да' : 'Нет'
  const operator = rule.op === 'gt' ? '>' : rule.op === 'lt' ? '<' : '='
  return label + ' ' + operator + ' ' + (value || '…')
}

// analysis-decision.ts restricts the built-in rule to offers in the extended
// procurement schema. A copied rule has a fresh id and no such restriction.
export function limitedToOffers(config: Config, rule: Rule) {
  if (rule.id !== 'check_price') return false
  const roles = new Set(config.fields.filter(f => f.scope === 'item').map(fieldRole))
  return ['culture', 'price', 'delivered_price', 'buyer_quote_request'].every(role => roles.has(role))
}

// The built-in missing-price rule does not create a manager task (work-plan.ts).
export function priceGuard(rule: Rule) {
  return rule.id === 'check_price' && rule.field === 'price' && rule.op === 'empty'
}

export function actionLabel(rule: Rule, action: Action = rule.action) {
  return action === 'manager_review' && priceGuard(rule) ? 'Оставить цену открытой' : names[action]
}

export function precedingRule(config: Config, index: number) {
  const rule = config.rules[index]
  const standard = earlierMatch(config, index)
  if (rule.op !== 'eq' || ruleIssue(config, rule)) return standard
  const field = config.fields.find(f => f.id === rule.field)
  const value = field?.type === 'number' ? numericLimit(rule.value) : undefined
  // A precise value can also be wholly covered by a wider numerical range.
  // Text uses the same normalization as analysis-field.same, unlike enums.
  const limit = standard < 0 ? index : standard
  const more = config.rules.slice(0, limit).findIndex(old => {
    if (old.field !== rule.field || ruleIssue(config, old)) return false
    if (field?.type === 'text') return old.op === 'eq' && norm(old.value) === norm(rule.value)
    if (value == null) return false
    const bound = numericLimit(old.value)
    return bound != null && ((old.op === 'gt' && value > bound) || (old.op === 'lt' && value < bound))
  })
  return more < 0 ? standard : more
}

export function prioritize(rules: Rule[], index: number, before: number) {
  if (!rules[index] || before < 0 || before >= index) return rules
  return rules.toSpliced(index, 1).toSpliced(before, 0, rules[index])
}

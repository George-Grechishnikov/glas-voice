import type { Field, Rule } from './shared.ts'

export function allowsComparison(field: Field | undefined, op: string) {
  return op !== 'gt' && op !== 'lt' || field?.type === 'number'
}

// Reject empty strings, mixed separators and partial numeric parses. Accept
// a decimal comma or properly grouped thousands from a Russian spreadsheet.
export function numericLimit(input: string) {
  const clean = input.trim()
  if (!/^[+-]?(?:\d+|\d{1,3}(?:[ \u00a0\u202f]\d{3})+)(?:[.,]\d+)?$/u.test(clean)) return
  const n = Number(clean.replace(/\s/gu, '').replace(',', '.'))
  return Number.isFinite(n) ? n : undefined
}

export function logicalValue(input: string) {
  const text = input.trim().toLowerCase()
  if (text === 'да' || text === 'true') return true
  if (text === 'нет' || text === 'false') return false
}

export function ruleProblem(field: Field, rule: Rule) {
  if (rule.op === 'empty' || rule.op === 'filled') return ''
  if (!allowsComparison(field, rule.op)) return 'Сравнение «больше» и «меньше» доступно только для чисел.'
  if (field.type === 'number' && numericLimit(rule.value) == null) return 'Укажите число для сравнения с полем «' + field.label + '».'
  if (field.type === 'boolean' && logicalValue(rule.value) == null) return 'Выберите «Да» или «Нет» для поля «' + field.label + '».'
  if (field.type === 'enum' && !field.options?.includes(rule.value)) return 'Выберите вариант из списка «' + field.label + '».'
  if (field.type === 'date' && (!/^\d{4}-\d\d-\d\d$/u.test(rule.value) || !Number.isFinite(Date.parse(rule.value)) ||
      new Date(rule.value).toISOString().slice(0, 10) !== rule.value)) return 'Проверьте дату в условии.'
  if (field.type === 'datetime' && (!/(?:Z|[+-]\d\d:\d\d)$/iu.test(rule.value) || !Number.isFinite(Date.parse(rule.value))))
    return 'Укажите дату и время с часовым поясом в формате ISO 8601.'
  return ''
}

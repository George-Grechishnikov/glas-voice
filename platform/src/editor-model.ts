import { roleProblem } from '../field-roles.ts'
import { allowsComparison, logicalValue, numericLimit, ruleProblem } from '../field-rules.ts'
import type { Config, Field, Rule, Stage } from '../shared.ts'

type Schema = Pick<Config, 'fields' | 'stages'>
export const fieldTypes: Record<Field['type'], string> = {
  text: 'Текст', number: 'Число', boolean: 'Да / нет', date: 'Дата', datetime: 'Дата и время', enum: 'Список'
}
export const editorLimits = { fields: 80, options: 50, stages: 30, rules: 100, instructions: 12_000 }
export const normalized = (s: string) => s.normalize('NFKC').trim().toLowerCase().replaceAll('ё', 'е').replace(/\s+/gu, ' ')
export const needsValue = (op: Rule['op']) => op !== 'empty' && op !== 'filled'

export function fieldIssue(field: Field) {
  if (!field.label.trim()) return 'Введите название поля.'
  if (field.type !== 'enum') return ''
  const options = field.options?.map(s => s.trim()) ?? []
  if (!options.length || options.some(s => !s)) return 'Заполните варианты списка. Уберите пустые значения.'
  if (new Set(options).size !== options.length) return 'В списке повторяются варианты.'
  return ''
}

export function ruleIssue(config: Schema, rule: Rule) {
  const field = config.fields.find(f => f.id === rule.field)
  if (!field) return 'Выберите поле для условия.'
  if (rule.stageId && !config.stages.some(s => s.id === rule.stageId)) return 'Выберите этап воронки.'
  if (!allowsComparison(field, rule.op)) return 'После смены типа поля выберите подходящее условие.'
  if (needsValue(rule.op) && !rule.value.trim()) return 'Укажите значение условия.'
  // Validation on publication trims the options, but not the rule's value.
  return ruleProblem({ ...field, options: field.options?.map(s => s.trim()) }, rule)
}

export function schemaIssue(config: Schema & { rules: Rule[] }) {
  if (!config.fields.length || !config.stages.length) return 'Добавьте поля и этапы воронки.'
  for (const field of config.fields) {
    const problem = fieldIssue(field)
    if (problem) {
      const section = field.scope === 'item' ? 'Позиции' : 'Контакт'
      const label = field.label.trim() ? '«' + field.label + '»' : 'Поле без названия'
      return section + ' · ' + label + '. ' + problem
    }
  }
  const conflict = roleProblem(config.fields)
  if (conflict) return conflict
  const stage = config.stages.findIndex(s => !s.label.trim())
  if (stage >= 0) return 'Введите название этапа ' + (stage + 1) + '.'
  for (const [i, rule] of config.rules.entries()) {
    const problem = ruleIssue(config, rule)
    if (problem) return 'Правило ' + (i + 1) + '. ' + problem
  }
  return ''
}

function comparable(field: Field, value: string) {
  switch (field.type) {
    case 'number': return numericLimit(value)
    case 'datetime': return Date.parse(value)
    case 'boolean': return logicalValue(value)
    default: return value
  }
}

// Report overlaps as hints. Refusals and certain saved templates can override
// first-match routing, so even equivalent conditions must remain editable.
export function earlierMatch(config: Schema & { rules: Rule[] }, index: number) {
  const next = config.rules[index]
  const field = config.fields.find(f => f.id === next.field)
  if (!field || ruleIssue(config, next)) return -1
  return config.rules.findIndex((old, i) => {
    if (i >= index || old.field !== next.field || ruleIssue(config, old)) return false
    if (old.op === 'filled') return next.op !== 'empty'
    if (old.op !== next.op) return false
    if (old.op === 'empty') return true
    const a = comparable(field, old.value)
    const b = comparable(field, next.value)
    if (typeof a === 'number' && typeof b === 'number') {
      if (old.op === 'gt') return a <= b
      if (old.op === 'lt') return a >= b
    }
    return a === b
  })
}

export function replaced<T extends { id: string }>(list: T[], id: string, patch: Partial<T>): T[] {
  return list.map(row => row.id === id ? { ...row, ...patch } : row)
}

// Swap only the displayed neighbours. Rows in other CRM sections retain their order.
export function swapped<T extends { id: string }>(list: T[], id: string, neighbour?: string): T[] {
  const a = list.find(row => row.id === id)
  const b = list.find(row => row.id === neighbour)
  if (!a || !b) return list
  return list.map(row => row === a ? b : row === b ? a : row)
}

export function copyLabel(list: (Field | Stage)[], label: string) {
  const taken = new Set(list.map(f => normalized(f.label)))
  for (let n = 1; ; n++) {
    const suffix = n === 1 ? ' (копия)' : ' (копия ' + n + ')'
    const copy = label.trim().slice(0, 200 - suffix.length).trimEnd() + suffix
    if (!taken.has(normalized(copy))) return copy
  }
}

export function copyField(fields: Field[], source: Field, id: string): Field {
  // A copied binding could route both extracted values to the same CRM column.
  return { ...source, id, label: source.label.trim() ? copyLabel(fields, source.label) : '', role: 'custom' }
}

export function newRule(id: string, field: string, stageId: string): Rule {
  return { id, field, stageId, op: 'empty', value: '', action: 'manager_review' }
}

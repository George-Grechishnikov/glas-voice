import type { Config } from '../shared.ts'
import { toolIssues } from './resource-model.ts'
import { roleProblem } from '../field-roles.ts'
import { fieldIssue, ruleIssue } from './editor-model.ts'

export const sections = {
  script: 'Сценарий', fields: 'Поля CRM', rules: 'Этапы и правила',
  knowledge: 'База знаний', tools: 'Инструменты', phone: 'Расписание'
}
export type Area = keyof typeof sections

export function publicationIssues(config: Config) {
  const issues = new Map<Area, string>()
  const { fields, rules, stages, tools, phone } = config
  const missing = [
    !config.name.trim() && 'название', !config.manager.trim() && 'роль менеджера',
    !config.goal.trim() && 'цель звонка', !config.instructions.trim() && 'инструкции'
  ].filter(Boolean)
  if (missing.length) issues.set('script', 'Заполните ' + missing.join(', ') + '.')
  const field = fields.findIndex(f => fieldIssue(f))
  const conflict = roleProblem(fields)
  if (!fields.length) issues.set('fields', 'Добавьте хотя бы одно поле.')
  else if (field >= 0) {
    const f = fields[field]
    issues.set('fields', (f.scope === 'contact' ? 'Контакт' : 'Позиции') + ' · ' + (f.label.trim() || 'Поле без названия') + '. ' + fieldIssue(f))
  } else if (conflict) issues.set('fields', conflict)
  const stage = stages.findIndex(s => !s.label.trim())
  const rule = rules.findIndex(r => ruleIssue(config, r))
  if (!stages.length) issues.set('rules', 'Добавьте хотя бы один этап.')
  else if (stage >= 0) issues.set('rules', 'Введите название этапа ' + (stage + 1) + '.')
  else if (rule >= 0) issues.set('rules', 'Правило ' + (rule + 1) + '. ' + ruleIssue(config, rules[rule]))
  const names = new Set(['search_kb', 'end_call'])
  for (const [i, t] of tools.entries()) {
    if (!/^[A-Za-z_][A-Za-z0-9_-]{0,63}$/.test(t.name) || names.has(t.name) || !t.url.trim()
      || (t.trigger === 'after' ? t.method !== 'POST' : !t.description.trim())) {
      issues.set('tools', 'Проверьте настройки инструмента ' + (t.name || i + 1) + '.')
      break
    }
    const problem = t.enabled && toolIssues(t, tools)[0]
    if (problem) {
      issues.set('tools', t.name + ' · ' + problem)
      break
    }
    names.add(t.name)
  }
  if (!phone.start || !phone.end || !phone.evening || phone.start === phone.end || !phone.attempts || !phone.interval)
    issues.set('phone', 'Проверьте рабочие часы, число попыток и интервал.')
  return [...issues].map(([area, message]) => ({ area, message }))
}

type Group = 'fields' | 'stages' | 'rules' | 'knowledge' | 'tools'
const groups: Record<Group, string> = {
  fields: 'Поля CRM', stages: 'Этапы', rules: 'Правила', knowledge: 'Источники', tools: 'Инструменты'
}

// PostgreSQL JSONB can reorder object properties. Only array order is meaningful.
function equal(left: unknown, right: unknown): boolean {
  if (left === right) return true
  if (!left || !right || typeof left !== 'object' || typeof right !== 'object') return false
  if (Array.isArray(left) || Array.isArray(right))
    return Array.isArray(left) && Array.isArray(right) && left.length === right.length && left.every((v, i) => equal(v, right[i]))
  const a = left as Record<string, unknown>, b = right as Record<string, unknown>
  return [...new Set([...Object.keys(a), ...Object.keys(b)])].every(k => equal(a[k], b[k]))
}

export function changes(before: Config, after: Config) {
  const result: { title: string, detail: string }[] = []
  const basics = { name: 'Название', manager: 'Роль менеджера', goal: 'Цель звонка', instructions: 'Инструкции' }
  for (const key of Object.keys(basics) as (keyof typeof basics)[]) {
    if (before[key] !== after[key]) result.push({ title: basics[key], detail: after[key] || 'Очищено' })
  }
  for (const key of Object.keys(groups) as Group[]) {
    const previous = new Map(before[key].map(row => [row.id, row]))
    const next = new Map(after[key].map(row => [row.id, row]))
    const added = after[key].filter(row => !previous.has(row.id))
    const removed = before[key].filter(row => !next.has(row.id))
    const changed = after[key].filter(row => previous.has(row.id) && !equal(previous.get(row.id), row))
    const moved = !equal([...previous.keys()].filter(id => next.has(id)), [...next.keys()].filter(id => previous.has(id)))
    const detail = [
      added.length && 'Добавлено ' + added.length, removed.length && 'Удалено ' + removed.length,
      changed.length && 'Изменено ' + changed.length, moved && 'Изменён порядок'
    ].filter(Boolean).join(' · ')
    if (detail) result.push({ title: groups[key], detail })
  }
  if (!equal(before.crmBlocks ?? [], after.crmBlocks ?? []))
    result.push({ title: 'Блоки CRM', detail: after.crmBlocks?.map(b => b.title).join(' · ') || 'Удалены' })
  if (!equal(before.phone, after.phone)) result.push({ title: 'Настройки линии', detail: 'Изменены' })
  return result
}

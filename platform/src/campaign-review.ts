import type { Config } from '../shared.ts'
import { toolIssues } from './resource-model.ts'
import { roleProblem } from '../field-roles.ts'
import { actionLabel, conditionLabel } from './rule-routing.ts'
import { fieldIssue, fieldTypes, ruleIssue } from './editor-model.ts'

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
  if (!issues.has('fields')) {
    const titles = new Set(['основные'])
    for (const block of config.crmBlocks ?? []) {
      const title = block.title.normalize('NFKC').trim().toLowerCase().replaceAll('ё', 'е').replace(/\s+/gu, ' ')
      if (!title || titles.has(title) || !block.fields.length || block.fields.length > 6 ||
          new Set(block.fields).size !== block.fields.length || block.fields.some(id => !fields.some(f => f.id === id))) {
        issues.set('fields', 'Проверьте название и состав блока CRM «' + (block.title || 'Без названия') + '».')
        break
      }
      titles.add(title)
    }
  }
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
export function equal(left: unknown, right: unknown): boolean {
  if (left === right) return true
  if (!left || !right || typeof left !== 'object' || typeof right !== 'object') return false
  if (Array.isArray(left) || Array.isArray(right))
    return Array.isArray(left) && Array.isArray(right) && left.length === right.length && left.every((v, i) => equal(v, right[i]))
  const a = left as Record<string, unknown>, b = right as Record<string, unknown>
  return [...new Set([...Object.keys(a), ...Object.keys(b)])].every(k => equal(a[k], b[k]))
}

// Offset in code points, not UTF-16 units. A change near the end of a long
// script should be visible without scrolling through all of its paragraphs.
export function firstDifference(before: string, after: string) {
  const a = Array.from(before), b = Array.from(after)
  let at = 0
  while (at < a.length && a[at] === b[at]) at++
  function excerpt(chars: string[]) {
    const start = Math.max(0, at - 44), end = at + 110
    return (start ? '…' : '') + chars.slice(start, end).join('') + (end < chars.length ? '…' : '')
  }
  return { line: a.slice(0, at).filter(c => c === '\n').length + 1, before: excerpt(a), after: excerpt(b) }
}

export function changes(before: Config, after: Config) {
  const result: { title: string, detail: string, previous?: string }[] = []
  const basics = { name: 'Название', manager: 'Роль менеджера', goal: 'Цель звонка', instructions: 'Инструкции' }
  for (const key of Object.keys(basics) as (keyof typeof basics)[]) {
    if (before[key] !== after[key]) result.push({ title: basics[key], previous: before[key], detail: after[key] })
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

// Details are deliberately projected from the draft. Documents, credentials,
// tool arguments and URLs must not end up in the version comparison.
export function changeDetails(before: Config, after: Config) {
  const result = new Map<string, string[]>()
  for (const key of Object.keys(groups) as Group[]) {
    const old = new Map(before[key].map((row, index) => [row.id, { row, index }]))
    const current = new Map(after[key].map((row, index) => [row.id, { row, index }]))
    const describe = (c: Config, index: number) => {
      if (key === 'rules') {
        const rule = c.rules[index]
        const field = c.fields.find(f => f.id === rule.field)
        const stage = c.stages.find(s => s.id === rule.stageId)
        return conditionLabel(field, rule) + ' → ' + [stage?.label, actionLabel(rule)].filter(Boolean).join(' · ')
      }
      if (key === 'fields') {
        const f = c.fields[index]
        return [f.label || 'Без названия', f.scope === 'item' ? 'Позиция' : 'Контакт',
          fieldTypes[f.type], f.required ? 'Обязательное' : 'Необязательное'].join(' · ')
      }
      if (key === 'tools') {
        const t = c.tools[index]
        return (t.name || 'Без названия') + (t.enabled ? ' · Включён' : ' · Выключен')
      }
      return key === 'stages' ? c.stages[index].label || 'Без названия' : c.knowledge[index].name
    }
    const lines: string[] = []
    for (const [id, { row, index }] of current) {
      const was = old.get(id)
      if (!was) lines.push('Добавлено · ' + describe(after, index))
      else if (!equal(was.row, row)) {
        const left = describe(before, was.index), right = describe(after, index)
        lines.push('Изменено · ' + (left === right ? left : left + ' → ' + right))
      }
    }
    for (const [id, { index }] of old) if (!current.has(id)) lines.push('Удалено · ' + describe(before, index))
    const shared = [...old.keys()].filter(id => current.has(id))
    const moved = [...current.keys()].filter(id => old.has(id))
    if (!equal(shared, moved)) {
      lines.push('Новый порядок')
      for (const { index } of current.values()) lines.push((index + 1) + '. ' + describe(after, index))
    }
    if (lines.length) result.set(groups[key], lines)
  }
  return result
}

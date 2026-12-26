import { fieldRole, roleChoices, roleProblem } from '../field-roles.ts'
import type { Field, Rule } from '../shared.ts'

// Keep a deliberate opt-out when changing types. An incompatible binding must
// be removed before the next save, even when the editor is collapsed.
export function changeFieldType(field: Field, type: Field['type']): Partial<Field> {
  const patch: Partial<Field> = { type }
  if (field.role && field.role !== 'custom' && !roleChoices({ ...field, type }).some(r => r.id === field.role)) {
    patch.role = undefined
  }
  return patch
}

export function fieldWarnings(fields: Field[]) {
  const warnings = new Map<string, string>()
  const groups = new Map<string, Field[]>()
  for (const field of fields) {
    const role = fieldRole(field)
    if (!role || role === 'custom') continue
    // Both the crop and a user-defined title start a row. Picking both would
    // leave the extractor unable to tell where one position ends.
    const key = role === 'culture' ? 'item_anchor' : role
    const group = groups.get(key) ?? []
    group.push(field)
    groups.set(key, group)
  }
  for (const [role, group] of groups) {
    if (group.length < 2) continue
    const message = role === 'item_anchor'
      ? 'Выберите одно поле для начала строки. Для остальных выберите «Своё поле».'
      : 'Это назначение повторяется. Оставьте его у одного поля или выберите «Своё поле».'
    for (const field of group) warnings.set(field.id, message)
  }
  const anchor = groups.get('item_anchor')?.find(f => fieldRole(f) === 'item_anchor')
  if (anchor) {
    for (const field of fields) {
      if (field === anchor || field.scope !== 'item' || !fieldRole(field) || warnings.has(field.id)) continue
      const conflict = roleProblem([anchor, field])
      if (!conflict) continue
      warnings.set(field.id, conflict)
      if (!warnings.has(anchor.id)) warnings.set(anchor.id, 'Это начало строки несовместимо с показателями зерна. Для них выберите «Культура».')
    }
  }
  return { warnings, hasAnchor: groups.has('item_anchor') }
}

// Freeze the linked ids when editing starts. While typing, a value can briefly
// be empty or identical to another option. That must not reassign its rules.
export function optionRuleIds(field: Field, value: string, rules: Rule[]) {
  const key = value.trim()
  if (!key || field.options?.filter(option => option.trim() === key).length !== 1) return []
  return rules.filter(rule => rule.field === field.id && rule.op === 'eq' && rule.value === key).map(rule => rule.id)
}

export function renameOptionRules(rules: Rule[], ids: string[], previous: string, value: string) {
  if (!ids.length || previous.trim() === value.trim()) return rules
  return rules.map(rule => ids.includes(rule.id) && rule.op === 'eq' && rule.value === previous.trim()
    ? { ...rule, value: value.trim() }
    : rule)
}

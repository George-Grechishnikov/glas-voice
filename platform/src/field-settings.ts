import { fieldRole, roleChoices } from '../field-roles.ts'
import type { Field } from '../shared.ts'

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
  return { warnings, hasAnchor: groups.has('item_anchor') }
}

import { fieldRole } from '../field-roles.ts'
import type { Field, Item } from '../shared.ts'
import type { Card } from './activity.ts'

// Semantic keys are for aligning table columns only. Individual facts,
// edits, quotes and JSON exports always use the ID on the original call.
export function columnKey(field: Field) {
  const role = fieldRole(field)
  const key = role ? 'role:' + role : 'field:' + field.id
  return field.scope + ':' + field.type + ':' + key
}

export function tableFields(current: Field[], cards: Card[]) {
  const byKey = fieldIndex(current)
  for (const { call } of cards) {
    for (const field of call?.schema?.fields ?? []) {
      const key = columnKey(field)
      if (!byKey.has(key)) byKey.set(key, field)
    }
  }
  return [...byKey.values()]
}

export function fieldIndex(fields: Field[]) {
  return new Map(fields.map(field => [columnKey(field), field]))
}

export function itemFact(item: Item | null, fields: Field[], role: string) {
  const field = fields.find(f => f.scope === 'item' && fieldRole(f) === role)
  return field && item?.fields[field.id]
}

export function roleIndex(fields?: Field[]) {
  const roles = new Map(fields?.map(field => [field.id, fieldRole(field)]))
  // Legacy calls without a stored schema used the built-in IDs directly.
  return (id: string) => fields ? roles.get(id) ?? '' : id
}

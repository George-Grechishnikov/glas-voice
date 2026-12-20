import type { Config, Mention, Result } from '../shared.ts'
import { fieldRole, reservedFieldId, roleProblem } from '../field-roles.ts'

// A projection exists only during extraction. The CRM, API, corrections,
// tools and exports continue to refer to the campaign's original field ids.
// Do not modify a stored schema, a transcript or another campaign's rule.
export function bindFields(config: Config) {
  const problem = roleProblem(config.fields)
  if (problem) throw new Error(problem)
  const incoming = new Map<string, string>()
  const outgoing = new Map<string, string>()
  const occupied = new Set(config.fields.map(f => f.id))
  const fields = config.fields.map((field, index) => {
    const role = fieldRole(field)
    let id = role ?? field.id
    if (!role && reservedFieldId(id)) {
      // A deliberately custom field might still have an old built-in id.
      id = 'unbound_' + index
      while (occupied.has(id)) id += '_'
      occupied.add(id)
    }
    incoming.set(field.id, id)
    outgoing.set(id, field.id)
    return field.id === id ? field : { ...field, id, role: role ?? 'custom' }
  })
  if (fields.every((field, i) => config.fields[i] === field)) return

  // A missing model key must not gain the privileges of a known role.
  const inputKey = (id: string) => incoming.get(id) ?? ''
  const outputKey = (id: string) => outgoing.get(id) ?? ''
  const rules = config.rules.map(r => ({ ...r, field: inputKey(r.field) }))
  function convert(result: Result, key: (field: string) => string): Result {
    const row = (values: Result['fields']) => Object.fromEntries(
      Object.entries(values).flatMap(([id, fact]) => key(id) ? [[key(id), fact]] : []))
    return { ...result, fields: row(result.fields), items: result.items.map(item => ({
      ...item, fields: row(item.fields)
    })) }
  }

  return {
    config: { ...config, fields, rules },
    inputKey,
    input: (result: Result) => convert(result, inputKey),
    output: (result: Result) => convert(result, outputKey),
    mentions: (rows: Mention[]) => rows.flatMap(m => {
      const field = outputKey(m.field)
      return field ? [{ ...m, field }] : []
    })
  }
}

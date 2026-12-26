import { z } from 'zod'
import { callLabels, conditionLabels, conditionProblem, resultLabels, sortLabels, type Filters } from './crm-filters.ts'
import { normalize, recentDates } from './filter-utils.ts'

const keys = <T extends string>(labels: Record<T, string>) => z.enum(Object.keys(labels) as T[])
const date = z.union([z.literal(''), z.iso.date()])
const condition = z.strictObject({
  field: z.string().min(1), mode: keys(conditionLabels), value: z.string(), upper: z.string()
}).refine(c => !conditionProblem(c))
const schema = z.object({
  name: z.string().trim().min(1).max(60),
  filters: z.strictObject({
    stage: z.string(), status: keys(callLabels).or(z.literal('')), outcome: keys(resultLabels).or(z.literal('')),
    sort: keys(sortLabels), from: date, to: date, recent: z.literal([1, 7, 30]).optional(),
    conditions: z.array(condition)
  }).refine(f => !f.from || !f.to || f.from <= f.to)
})

export type SavedFilter = z.output<typeof schema>
export const filterStorageKey = (id: string) => 'glas.filters.v1.' + id

// Parse entries separately. A broken entry must not silently turn into a
// broader query. The free-text search can contain a phone number, so omit it.
export function parseFilters(raw: string | null): SavedFilter[] {
  const list: unknown = JSON.parse(raw ?? '[]')
  if (!Array.isArray(list)) throw new Error('Invalid filters')
  return list.flatMap(item => {
    const parsed = schema.safeParse(item)
    return parsed.success ? [parsed.data] : []
  })
}

export function saveFilter(list: SavedFilter[], name: string, filters: Filters) {
  const { query: _query, ...saved } = filters
  const entry = schema.parse({ name, filters: saved })
  return [entry, ...list.filter(item => normalize(item.name) !== normalize(name))]
}

export function applyFilter(item: SavedFilter, timezone: string, now = Date.now()): Filters {
  const { recent } = item.filters
  const range = recent ? recentDates(timezone, recent, now) : {}
  return { ...item.filters, ...range, query: '' }
}

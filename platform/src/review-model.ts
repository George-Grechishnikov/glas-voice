import type { Field, Item, Result } from '../shared.ts'
import type { ProjectedCard as Card } from './position-export.ts'
import { fieldRole } from '../field-roles.ts'
import { indicators, positionTitle, type Indicator } from './position-data.ts'
import { itemFact, positionNumber } from './position-fields.ts'

function needsAttention(row: Indicator, item: Item | null, fields: Field[]) {
  if (row.kind === 'check' || row.basis === 'unclear') return true
  if (row.kind !== 'empty' || !row.field) return false
  if (row.field.required) return true
  if (!item || itemFact(item, fields, 'buyer_quote_request')?.value) return false
  const role = fieldRole(row.field)
  if (role === 'vat') return itemFact(item, fields, 'price')?.value != null
  if (role === 'delivered_vat') return itemFact(item, fields, 'delivered_price')?.value != null
  return role === 'price' && !item.amount && !itemFact(item, fields, 'delivered_price')?.value
}

// Surface pricing discrepancies before descriptive fields. Preserve the
// campaign's order among fields with the same priority.
function priority(row: Indicator) {
  if (row.basis) return 0
  const role = row.field && fieldRole(row.field)
  if (role === 'price' || role === 'delivered_price') return 0
  if (role === 'vat' || role === 'delivered_vat') return 1
  return role === 'volume' ? 2 : 3
}

// The list, badges and open card must agree even when a filter selects
// just one item from a multi-item conversation.
export function reviewGroups(card: Card, result: Result, schema: Field[]) {
  const { call } = card
  return [...result.items, null].flatMap((item, index) => {
    const scope = item ? 'item' : 'contact'
    const rows = indicators(card.originalResult ?? result, call, item, schema).filter(row => !row.field || row.field.scope === scope)
    if (!rows.length) return []
    const issues = rows.filter(row => needsAttention(row, item, schema)).sort((a, b) => priority(a) - priority(b))
    const missing = issues.filter(row => row.kind === 'empty' && !row.clips.length)
    const disputed = issues.filter(row => row.kind !== 'empty' || row.clips.length)
    const ordinal = positionNumber(card.originalResult ?? result, item) ?? index + 1
    const name = item && positionTitle(item, schema)
    const several = (card.originalResult ?? result).items.length > 1
    const title = !item ? 'По контакту' : !name ? 'Позиция ' + ordinal :
      several ? name + ' · № ' + ordinal : name
    return [{ key: item?.itemId ?? 'contact', title, item, rows, disputed, missing }]
  })
}

export type ReviewGroups = ReturnType<typeof reviewGroups>
export type ReviewFilter = 'all' | 'check' | 'missing' | 'other'

export function reviewEntry(card: Card, fields: Field[]) {
  const schema = card.call?.schema?.fields ?? fields
  const groups = card.result ? reviewGroups(card, card.result, schema) : []
  const disputed = groups.flatMap(g => g.disputed)
  const missing = groups.flatMap(g => g.missing)
  const hasPriceGap = !card.call?.edited && !!(card.call?.analysis?.priceCandidates?.length ||
    card.call?.analysis?.gapPriceConflicts?.length)
  const checks = [...new Set([...(hasPriceGap ? ['Цена'] : []), ...disputed.map(v => v.label)])]
  const gaps = [...new Set(missing.map(v => v.label))]
  const products = groups.filter(g => g.item).map(g => g.title)
  return { card, groups, products, checks, gaps }
}

export type ReviewEntry = ReturnType<typeof reviewEntry>
export function matchesReview(entry: ReviewEntry, mode: ReviewFilter) {
  if (mode === 'check') return !!entry.checks.length
  if (mode === 'missing') return !entry.checks.length && !!entry.gaps.length
  if (mode === 'other') return !entry.checks.length && !entry.gaps.length
  return true
}

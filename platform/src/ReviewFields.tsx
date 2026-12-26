import { ChevronDown } from 'lucide-react'
import type { Call, Field, Item, Result } from '../shared.ts'
import type { ProjectedCard as Card } from './position-export.ts'
import { fieldRole } from '../field-roles.ts'
import { indicators, positionTitle, type Indicator } from './position-data.ts'
import { itemFact } from './position-fields.ts'
import { IndicatorList, PositionDetails, type Edit } from './Positions.tsx'
import { OfferSummary } from './OfferSummary.tsx'

type Props = {
  card: Card, result: Result, schema: Field[],
  openCall: (id: Call['id'], ms?: number) => void, edit: (v: Edit) => void
}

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

// Show contact-wide issues only once. Editing and evidence remain tied to
// the original item and version even when the campaign has since changed.
export function ReviewFields({ card, result, schema, openCall, edit }: Props) {
  const { call } = card
  const groups = [...result.items, null].flatMap((item, index) => {
    const scope = item ? 'item' : 'contact'
    const rows = indicators(card.originalResult ?? result, call, item, schema).filter(row => !row.field || row.field.scope === scope)
    if (!rows.length) return []
    const issues = rows.filter(row => needsAttention(row, item, schema))
    const ordinal = item && card.originalResult ? card.originalResult.items.indexOf(item) : index
    const title = item ? positionTitle(item, schema) || 'Позиция ' + (ordinal + 1) : 'По контакту'
    return [{ key: item?.itemId ?? 'contact', title, item, rows, issues }]
  })
  const total = groups.reduce((count, g) => count + g.issues.length, 0)
  const actions = { card, openCall, edit }
  return <div className="pos-wrap pos-work">
    <OfferSummary fields={schema} result={result} seek={call ? ms => openCall(call.id, ms) : undefined} />
    {total > 0 && <div className="pos-tasks">
      <h4>Нужно уточнить <span>{total}</span></h4>
      {groups.filter(g => g.issues.length).map(g => <section key={g.key}>
        {groups.length > 1 && <h5>{g.title}</h5>}
        <IndicatorList {...actions} item={g.item} rows={g.issues} />
      </section>)}
    </div>}
    {groups.length > 0 && <details className="pos-all">
      <summary>Все показатели и цитаты <ChevronDown size={16} /></summary>
      {groups.map(g => <section key={g.key}>
        {groups.length > 1 && <h4 className="pos-number">{g.title}</h4>}
        <PositionDetails {...actions} item={g.item} rows={g.rows} />
      </section>)}
    </details>}
  </div>
}

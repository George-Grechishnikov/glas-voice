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

// Surface pricing discrepancies before descriptive fields. Preserve the
// campaign's order among fields with the same priority.
function priority(row: Indicator) {
  if (row.basis) return 0
  const role = row.field && fieldRole(row.field)
  if (role === 'price' || role === 'delivered_price') return 0
  if (role === 'vat' || role === 'delivered_vat') return 1
  return role === 'volume' ? 2 : 3
}

// Show contact-wide issues only once. Editing and evidence remain tied to
// the original item and version even when the campaign has since changed.
export function ReviewFields({ card, result, schema, openCall, edit }: Props) {
  const { call } = card
  const groups = [...result.items, null].flatMap((item, index) => {
    const scope = item ? 'item' : 'contact'
    const rows = indicators(card.originalResult ?? result, call, item, schema).filter(row => !row.field || row.field.scope === scope)
    if (!rows.length) return []
    const issues = rows.filter(row => needsAttention(row, item, schema)).sort((a, b) => priority(a) - priority(b))
    const missing = issues.filter(row => row.kind === 'empty' && !row.clips.length)
    const disputed = issues.filter(row => row.kind !== 'empty' || row.clips.length)
    const ordinal = item && card.originalResult ? card.originalResult.items.indexOf(item) : index
    const name = item && positionTitle(item, schema)
    const several = (card.originalResult ?? result).items.length > 1
    const title = !item ? 'По контакту' : !name ? 'Позиция ' + (ordinal + 1) :
      several ? name + ' · № ' + (ordinal + 1) : name
    return [{ key: item?.itemId ?? 'contact', title, item, rows, disputed, missing }]
  })
  const actions = { card, openCall, edit }
  function tasks(kind: 'disputed' | 'missing') {
    const targeted = groups.filter(g => g[kind].length)
    const total = targeted.reduce((sum, g) => sum + g[kind].length, 0)
    if (!total) return null
    const label = kind === 'disputed' ? 'Сверить по разговору' : 'Не хватает данных'
    return <details className="pos-tasks" open={kind === 'disputed' || !groups.some(g => g.disputed.length)}>
      <summary>{label} <span>{total}</span><ChevronDown size={16}/></summary>
      {targeted.map(g => <section key={g.key}>
        {groups.length > 1 && <h5>{g.title}</h5>}
        <IndicatorList {...actions} item={g.item} rows={g[kind]} />
      </section>)}
    </details>
  }
  return <div className="pos-wrap pos-work">
    <OfferSummary fields={schema} result={result} seek={call ? ms => openCall(call.id, ms) : undefined} />
    {tasks('disputed')}
    {tasks('missing')}
    {groups.length > 0 && <details className="pos-all">
      <summary>Все показатели и цитаты <ChevronDown size={16} /></summary>
      {groups.map(g => <section key={g.key}>
        {groups.length > 1 && <h4 className="pos-number">{g.title}</h4>}
        <PositionDetails {...actions} item={g.item} rows={g.rows} />
      </section>)}
    </details>}
  </div>
}

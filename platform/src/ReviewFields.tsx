import { ChevronDown } from 'lucide-react'
import type { Call, Field, Result } from '../shared.ts'
import type { ProjectedCard as Card } from './position-export.ts'
import type { ReviewGroups } from './review-model.ts'
import { IndicatorList, PositionDetails, type Edit } from './Positions.tsx'
import { OfferSummary } from './OfferSummary.tsx'

type Props = {
  card: Card, result: Result, schema: Field[], groups: ReviewGroups,
  openCall: (id: Call['id'], ms?: number) => void, edit: (v: Edit) => void
}

// Show contact-wide issues only once. Editing and evidence remain tied to
// the original item and version even when the campaign has since changed.
export function ReviewFields({ card, result, schema, groups, openCall, edit }: Props) {
  const { call } = card
  const actions = { card, openCall, edit }
  function tasks(kind: 'disputed' | 'missing') {
    const targeted = groups.filter(g => g[kind].length)
    const total = targeted.reduce((sum, g) => sum + g[kind].length, 0)
    if (!total) return null
    const label = kind === 'disputed' ? 'Неоднозначные значения' : 'Нет данных'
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

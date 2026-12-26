import type { Call } from '../../shared.ts'
import { fieldRole } from '../../field-roles.ts'
import { analysisStatus } from '../analysis-status.ts'

const shortNames = new Map([
  ['pickup_point', 'Место вывоза'], ['wheat_class', 'Класс пшеницы'], ['quality', 'Качество'],
  ['price', 'Цена с места'], ['delivered_price', 'Цена с доставкой']
])

// Give the reviewer a starting point, never a new value for the CRM. Prioritise
// conflicting values over ordinary gaps, and never interpret silence as speech.
export function reviewCue(call: Call) {
  if (analysisStatus(call)?.state !== 'review') return
  if (!call.edited) {
    const conflict = call.analysis?.gapPriceConflicts?.[0]
    if (conflict) return { ms: conflict.ms, label: 'Расхождение в цене' }
    const hint = call.analysis?.priceCandidates?.[0]
    if (hint) return { ms: hint.ms, label: 'Возможная сумма' }
    const draft = call.analysis?.mentions?.find(m => m.status === 'unclear' && m.quote.trim())
    if (draft) {
      const field = call.schema?.fields.find(f => f.id === draft.field)
      const label = field && (shortNames.get(fieldRole(field) ?? '') ?? field.label)
      return { ms: draft.ms, label: label && label.length <= 22 ? label : 'Неясный ответ' }
    }
  }
  const gaps = call.transcriptState?.gaps.filter(g => !g.reviewed && g.speaker === 'user' && (!g.acoustic || g.proposal))
  // Without a draft the longest unreviewed interval is more useful than a
  // short break before the first reply. This is a listening aid only.
  const gap = gaps?.find(g => g.proposal) ?? gaps?.reduce((longest, g) =>
    !longest || g.endMs - g.ms > longest.endMs - longest.ms ? g : longest, gaps[0])
  if (gap) return { ms: gap.ms, label: 'Пропуск в ответе', view: 'gaps' as const }
}

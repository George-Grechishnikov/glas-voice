import type { OfferRef as Selection } from './compare-offers.ts'
import type { ProjectedCard } from './position-export.ts'

export type { Selection }
export const limit = 3

export function selectedPosition(a: Selection, b: Selection) {
  return a.key === b.key && a.itemId === b.itemId
}

export function changeSelection(current: Selection[], target: Selection) {
  const remaining = current.filter(ref => !selectedPosition(ref, target))
  if (remaining.length < current.length) return remaining
  return current.length === limit ? current : [...current, target]
}

// Keep references only. Always resolve against the whole current campaign,
// so changing a filter preserves the selection and deleted lots cannot return.
export function availablePositions(current: Selection[], cards: ProjectedCard[]) {
  return current.filter(ref => cards.some(card => card.key === ref.key &&
    card.result?.items.some(item => item.itemId === ref.itemId)))
}

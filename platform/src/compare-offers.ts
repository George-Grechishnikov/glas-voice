import { fieldRole } from '../field-roles.ts'
import { tradeNumbers } from '../language/evidence.ts'
import { declaredTax, explicitlyNoTax } from '../language/tax.ts'
import type { Field } from '../shared.ts'
import { indicators, isPrice, type Indicator } from './position-data.ts'
import { columnKey, positionNumber } from './position-fields.ts'
import type { ProjectedCard } from './position-export.ts'

export type OfferRef = { key: string, itemId: string }

const order = ['price', 'vat', 'delivered_price', 'delivered_vat', 'amount', 'volume', 'culture', 'item_anchor',
  'district', 'pickup_point', 'shipping', 'delivery_to', 'wheat_class', 'protein', 'moisture', 'gluten', 'quality']
const titles: Record<string, string> = {
  price: 'Цена с места', vat: 'НДС с места', delivered_price: 'С доставкой',
  delivered_vat: 'НДС с доставкой', pickup_point: 'Место вывоза', district: 'Район',
  shipping: 'Отгрузка', quality: 'Качество', culture: 'Культура', volume: 'Объём'
}
const roleOf = (row: Indicator) => row.field ? fieldRole(row.field) : row.basis ? 'amount' : undefined

// Inclusion and rate are independent. Never treat an absent rate as zero,
// or a price excluding VAT as an offer from a tax-exempt supplier.
function taxGroup(row?: Indicator) {
  if (row?.kind !== 'saved') return
  if (explicitlyNoTax(row.text)) return 'без НДС'
  const included = declaredTax(row.text)
  const rates = tradeNumbers(row.text)
  if (included == null || rates.length > 1 || rates.some(n => n.unit !== '%' || n.value < 0 || n.value > 100)) return
  const rate = rates.length ? ' ' + rates[0].value.toLocaleString('ru-RU') + '%' : ''
  return 'НДС' + rate + (included ? ' включён' : ' не включён')
}

function resolve(ref: OfferRef, cards: ProjectedCard[], fields: Field[]) {
  const card = cards.find(c => c.key === ref.key)
  const result = card?.originalResult ?? card?.result
  const item = result?.items.find(it => it.itemId === ref.itemId)
  if (!card || !result || !item) return
  const schema = card.call?.schema?.fields ?? fields
  const rows = indicators(result, card.call, item, schema)
  const find = (role: string) => rows.find(row => roleOf(row) === role)
  const anchor = find('item_anchor') ?? find('culture')
  const product = anchor?.kind === 'saved' ? anchor.text.trim() : ''
  const ordinal = positionNumber(result, item)
  const active = result.refusal === 'active' && !result.conversationDeclined
  const accepted = active && !!result.acceptance?.terms.includes(item.itemId) &&
    ['price', 'vat', 'volume'].every(role => find(role)?.kind === 'saved')
  return {
    company: card.company || card.phone || 'Без названия', call: card.call, rows, product,
    ordinal, accepted, active, find
  }
}

type Offer = NonNullable<ReturnType<typeof resolve>>
type ComparisonRow = {
  key: string, label: string, detail?: string, rank: number, price: boolean,
  cells: (Indicator | undefined)[]
}

// The visible table is a projection only. Never promote a named amount to a
// unit price, or put unresolved and confirmed terms in the same comparison row.
function rowDefinition(offer: Offer, row: Indicator, column: number) {
  const role = roleOf(row) ?? ''
  const rank = order.includes(role) ? order.indexOf(role) : order.length
  const price = isPrice(role)
  const label = titles[role] ?? row.label
  const key = row.field ? columnKey(row.field) : row.id
  const base = { key, label, rank, price }
  if (row.basis) return {
    ...base, key: key + ':' + column, label: 'Названная сумма', detail: row.note
  }
  if (!row.field) return { ...base, key: key + ':' + column, detail: 'По записи' }
  if (!price) return { ...base, detail: row.field.scope === 'contact' ? 'По контакту' : undefined }
  const delivered = role === 'delivered_price'
  const tax = taxGroup(offer.find(delivered ? 'delivered_vat' : 'vat'))
  const destination = offer.find('delivery_to')
  const check = row.kind !== 'saved' || !offer.active || !offer.product || !tax ||
    delivered && destination?.kind !== 'saved'
  const group = check ? [column] : [offer.product.toLowerCase(), tax, delivered && destination?.text.trim().toLowerCase()]
  return {
    ...base, key: JSON.stringify([key, group]),
    detail: row.kind !== 'saved' ? 'Черновик' : !offer.active ? 'Разговор закрыт' :
      !tax ? 'Уточнить НДС' : delivered && destination?.kind !== 'saved' ? 'Уточнить пункт доставки' : tax
  }
}

export function compareOffers(selected: OfferRef[], cards: ProjectedCard[], fields: Field[]) {
  const columns = selected.map(ref => ({ ref, offer: resolve(ref, cards, fields) }))
  const groups = new Map<string, ComparisonRow>()
  columns.forEach(({ offer }, column) => {
    if (!offer) return
    for (const row of offer.rows) {
      if (row.kind === 'empty') continue
      const definition = rowDefinition(offer, row, column)
      const group = groups.get(definition.key) ?? { ...definition, cells: Array.from(columns, () => undefined) }
      group.cells[column] = row
      groups.set(definition.key, group)
    }
  })
  const rows = [...groups.values()].sort((a, b) => a.rank - b.rank)
  return { columns, rows, separated: rows.filter(row => row.price).length > 1 }
}

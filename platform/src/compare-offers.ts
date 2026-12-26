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
  if (included == null || rates.length !== 1 || rates.some(n => !Number.isFinite(n.value) || n.unit !== '%' || n.value < 0 || n.value > 100)) return
  return 'НДС ' + String(rates[0].value).replace('.', ',') + '%' + (included ? ' включён' : ' не включён')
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
    ordinal, accepted, active, find,
    raw: (row: Indicator) => row.field && (row.field.scope === 'item' ? item : result).fields[row.field.id]?.value
  }
}

type Offer = NonNullable<ReturnType<typeof resolve>>
type ComparisonRow = {
  key: string, label: string, detail?: string, role: string, rank: number, price: boolean,
  cells: (Indicator | undefined)[]
}

// The visible table is a projection only. Never promote a named amount to a
// unit price, or put unresolved and confirmed terms in the same comparison row.
function rowDefinition(offer: Offer, row: Indicator, column: number) {
  const role = roleOf(row) ?? ''
  const rank = order.includes(role) ? order.indexOf(role) : order.length
  const price = isPrice(role)
  const label = titles[role] ?? row.label
  // The same custom field ID can be reused with a new label or unit.
  const key = row.field ? JSON.stringify([columnKey(row.field), role ? null : row.field.label]) : row.id
  const base = { key, label, role, rank, price }
  if (row.basis) return {
    ...base, key: key + ':' + column, label: 'Названная сумма', detail: row.note
  }
  if (!row.field) return { ...base, key: key + ':' + column, detail: 'По записи' }
  if (!price) return { ...base, detail: row.field.scope === 'contact' ? 'По контакту' : undefined }
  const basis = unitPriceBasis(offer, row)
  return {
    ...base, key: JSON.stringify([key, basis.problem ? column : basis.group]),
    detail: basis.problem ?? basis.tax
  }
}

// Compare only canonical ₽/т facts, never a draft, a lot total or a number
// parsed back out of a formatted label. Do the arithmetic in kopecks.
function unitPriceBasis(offer: Offer, row: Indicator) {
  const delivered = roleOf(row) === 'delivered_price'
  const tax = taxGroup(offer.find(delivered ? 'delivered_vat' : 'vat'))
  const destination = offer.find('delivery_to')
  const point = delivered && destination?.kind === 'saved' ? destination.text.trim().toLowerCase() : ''
  const value = offer.raw(row)
  const kopecks = typeof value === 'number' ? Math.round(value * 100) : NaN
  const problem = !offer.active ? 'Одна из позиций закрыта. Цены не сравниваем.' :
    row.kind !== 'saved' ? 'Для сравнения нужны подтверждённые цены.' :
    !Number.isSafeInteger(kopecks) || kopecks <= 0 || kopecks / 100 !== value ? 'Для сравнения нужна точная цена за тонну.' :
    !offer.product ? 'Чтобы сравнить цены, уточните товар.' :
    !tax ? 'Чтобы сравнить цены, уточните условия НДС.' :
    delivered && !point ? 'Для сравнения нужен пункт доставки.' : undefined
  return { problem, group: [offer.product.toLowerCase(), tax, point], kopecks, tax }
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

export type Comparison = ReturnType<typeof compareOffers>

// Hide only complete matches. Missing readings and uncertain values remain
// visible even when their display placeholders happen to look identical.
export function matchesAcrossOffers(row: ComparisonRow) {
  const first = row.cells[0]
  return row.cells.length > 1 && !!first && !first.basis &&
    row.cells.every(cell => cell?.kind === 'saved' && cell.text.trim() === first.text.trim())
}

export function priceSummary({ columns, rows }: Comparison) {
  const pickup = rows.filter(row => row.role === 'price')
  const primary = pickup.length ? pickup : rows.filter(row => row.role === 'delivered_price')
  const label = pickup.length ? 'Цена с места' : 'С доставкой'
  const price = primary.length ? columns.map((_, i) => primary.find(row => row.cells[i])?.cells[i]) : []
  const parameters = rows.filter(row => !primary.includes(row))
  const summary = { price, label, parameters, delta: undefined }
  if (columns.length < 2) return { ...summary, note: 'Выберите ещё одну позицию в таблице.' }
  if (!price.length) {
    const hasAmount = rows.some(r => r.cells.some(c => c?.basis))
    return { ...summary, note: hasAmount ? 'Названные суммы не пересчитываем в цену за тонну.' : '' }
  }
  const bases = columns.map(({ offer }, i) => {
    const reading = price[i]
    return offer && reading ? unitPriceBasis(offer, reading) : undefined
  })
  const issue = bases.find(b => b?.problem)?.problem
  const otherBasis = price.some((cell, i) => !cell && rows.some(row => row.role === 'delivered_price' && row.cells[i]))
  const reasons = [
    'Цены на разные товары не сравниваем.',
    'НДС учтён по-разному. Цены не сравниваем.',
    'Пункты доставки разные. Цены не сравниваем.'
  ]
  const mismatch = reasons.find((_, index) =>
    new Set(bases.map(b => b?.group[index]).filter(Boolean)).size > 1)
  const reason = mismatch ?? (otherBasis ? 'Цены с доставкой и самовывозом указаны отдельно.' :
    bases.some(b => !b) ? 'Для сравнения нужна цена за тонну по каждой позиции.' : issue)
  if (reason || primary.length !== 1) {
    return { ...summary, note: reason ?? 'Условия разные. Цены не сравниваем.' }
  }
  const values = bases.flatMap(b => b ? [b.kopecks] : [])
  return { ...summary, note: 'Разница между максимальной и минимальной ценой за тонну.',
    delta: (Math.max(...values) - Math.min(...values)) / 100 }
}

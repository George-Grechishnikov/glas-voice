import { fieldRole } from '../field-roles.ts'
import { tradeNumbers } from '../language/evidence.ts'
import { declaredTax } from '../language/tax.ts'
import { provisionalFact, type Field, type Item, type Result } from '../shared.ts'
import { factText, knownProduct, positionTitle } from './position-data.ts'
import { itemFact } from './position-fields.ts'

// Only project values written to the item's own schema. Never display a
// delivery price or a whole-lot amount in the pickup price column.
function reading(item: Item, schema: Field[], role: string) {
  const field = schema.find(f => f.scope === 'item' && fieldRole(f) === role)
  if (!field) return
  const proof = item.fields[field.id]
  const display = proof?.draftRubles ?? proof?.value
  if (display == null) return
  const provisional = provisionalFact(proof)
  return { text: factText(field, display), ms: proof.ms, provisional }
}

export function offerSummary(result: Result, schema: Field[]) {
  const keys = new Set(schema.filter(f => f.scope === 'item').map(fieldRole))
  if (!keys.has('price') || !keys.has('vat') || !keys.has('volume') ||
      result.refusal !== 'active' || result.conversationDeclined) return []
  return result.items.map((item, index) => {
    const name = positionTitle(item, schema) || 'Позиция ' + (index + 1)
    const weight = reading(item, schema, 'volume')
    const price = reading(item, schema, 'price')
    const tax = reading(item, schema, 'vat')
    const accepted = !!(weight && price && tax && !weight.provisional && !price.provisional && !tax.provisional &&
      result.acceptance?.terms.includes(item.itemId))
    return { id: item.itemId, name, weight, price, tax, accepted }
  })
}

// Generate a local summary only from the accepted item IDs. Never copy
// a quote, a free-text note, a phone number or a recording URL into it.
function taxLabel(value: unknown) {
  const included = typeof value === 'boolean' ? value : typeof value === 'string' ? declaredTax(value) : undefined
  if (included == null) return
  const numbers = typeof value === 'string' ? tradeNumbers(value) : []
  if (numbers.length > 1 || numbers.some(n => n.unit !== '%' || n.value < 0 || n.value > 100)) return
  if (numbers.length === 0 && !included && typeof value === 'string' && /без ндс/iu.test(value)) return 'без НДС'
  const rate = numbers.length ? ' ' + numbers[0].value.toLocaleString('ru-RU') + '%' : ''
  return 'НДС' + rate + (included ? ' включён' : ' не включён')
}

export function managerSummary(result: Result, schema: Field[]) {
  if (result.refusal !== 'active' || result.conversationDeclined || !result.acceptance?.terms.length) return ''
  const fields = schema.filter(f => f.scope === 'item')
  const logistics = new Map([
    ['district', 'район'], ['pickup_point', 'место вывоза'], ['shipping', 'условия отгрузки']
  ])
  const missing = new Set<string>()
  const rows: string[] = []
  for (const item of result.items) {
    if (!result.acceptance.terms.includes(item.itemId)) continue
    const value = (role: string) => {
      const fact = itemFact(item, fields, role)
      return fact && !provisionalFact(fact) ? fact.value : undefined
    }
    const name = value('culture')
    const crop = typeof name === 'string' && knownProduct(name)
    const volume = value('volume'), price = value('price'), tax = taxLabel(value('vat'))
    if (!crop || !tax || typeof volume !== 'number' || typeof price !== 'number' ||
        ![volume, price].every(v => Number.isFinite(v) && v > 0)) continue
    const number = (v: number) => v.toLocaleString('ru-RU', { maximumSignificantDigits: 16 })
    rows.push([crop, number(volume) + ' т', number(price) + ' ₽/т', tax].join(' · '))
    for (const [role, label] of logistics) {
      if (fields.some(f => f.required && fieldRole(f) === role) && !value(role)) missing.add(label)
    }
  }
  if (!rows.length) return ''
  const body = ['Условия с места', ...rows]
  if (missing.size) body.push('Уточнить ' + new Intl.ListFormat('ru').format(missing) + '.')
  if (rows.length < result.items.length) body.push('В сводке только проверенные позиции.')
  return body.join('\n')
}

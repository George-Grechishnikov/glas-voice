import type { Field } from './shared.ts'

// The editor owns ids. A role names the meaning of a field, never its place
// in the table. Known labels migrate old profiles without guessing at units.
type Definition = {
  id: string, label: string, scope: Field['scope'], types: Field['type'][], aliases: string[]
}

function item(id: string, label: string, type: Field['type'] = 'text', ...aliases: string[]): Definition {
  return { id, label, scope: 'item', types: [type], aliases: [label, ...aliases] }
}

const definitions: Definition[] = [
  { id: 'item_anchor', label: 'Начало отдельной позиции', scope: 'item', types: ['text', 'enum'], aliases: [] },
  item('culture', 'Культура'),
  item('district', 'Район отгрузки'),
  item('pickup_point', 'Населённый пункт или склад самовывоза'),
  item('volume', 'Объём, т', 'number', 'Объём в тоннах'),
  item('wheat_class', 'Класс пшеницы со слов продавца'),
  item('protein', 'Протеин, % при подтверждённой единице', 'number', 'Протеин, %'),
  item('moisture', 'Влажность, % при подтверждённой единице', 'number', 'Влажность, %'),
  item('gluten', 'Клейковина, % при подтверждённой единице', 'number', 'Клейковина, %'),
  item('quality', 'Прочие показатели качества со слов продавца', 'text', 'Качество'),
  item('shipping', 'Условия отгрузки', 'text', 'Отгрузка'),
  item('price', 'Цена продавца при самовывозе, ₽/т', 'number', 'Цена, ₽/т', 'Цена с места, ₽/т'),
  item('vat', 'НДС в цене с места', 'text', 'НДС'),
  item('delivered_price', 'Цена продавца с доставкой, ₽/т', 'number', 'Цена с доставкой, ₽/т'),
  item('delivery_to', 'Пункт доставки продавцом'),
  item('delivered_vat', 'НДС в цене с доставкой'),
  item('other_bid', 'Чужое предложение с места, дословно'),
  item('bid_gap', 'Сколько не хватило до цены продавца, дословно'),
  item('negotiation_floor', 'Порог переговоров, дословно, без согласия на продажу'),
  item('floor_vat', 'НДС в пороге переговоров'),
  item('buyer_quote_request', 'Просьба сначала назвать нашу цену, дословно'),
  { id: 'sale_date', label: 'Срок продажи', scope: 'contact', types: ['date'], aliases: ['Срок продажи'] },
  { id: 'callback_words', label: 'Просьба о перезвоне, дословно', scope: 'contact', types: ['text'], aliases: ['Просьба о перезвоне, дословно'] }
]

const normalize = (s: string) => s.normalize('NFKC').toLowerCase().replace(/ё/g, 'е').trim().replace(/\s+/gu, ' ')
const byId = new Map(definitions.map(d => [d.id, d]))
const byLabel = new Map(definitions.flatMap(d => d.aliases.map(label => [normalize(label), d] as const)))
const fits = (d: Definition, f: Field) => d.scope === f.scope && d.types.includes(f.type)

export function roleChoices(field: Field) {
  return definitions.filter(d => fits(d, field)).map(({ id, label }) => ({ id, label }))
}

export function fieldRole(field: Field): string | undefined {
  const d = field.role ? byId.get(field.role) : byId.get(field.id) ?? byLabel.get(normalize(field.label))
  return d && fits(d, field) ? d.id : undefined
}

export function reservedFieldId(id: string) {
  return byId.has(id)
}

// Reject ambiguous bindings before publishing. Drafts may be incomplete.
export function roleProblem(fields: Field[]) {
  const bound = new Map<string, Field>()
  for (const f of fields) {
    const role = fieldRole(f)
    if (!role) {
      if (f.role && f.role !== 'custom') return 'Проверьте тип и назначение поля «' + f.label + '».'
      continue
    }
    const key = role === 'culture' ? 'item_anchor' : role
    const previous = bound.get(key)
    if (previous) return 'У полей «' + previous.label + '» и «' + f.label + '» одинаковое назначение. Выберите для одного из них другое назначение или своё поле.'
    bound.set(key, f)
  }
  const anchor = bound.get('item_anchor')
  if (anchor && fieldRole(anchor) === 'item_anchor') {
    const lot = [...bound.values()].find(f => f.scope === 'item' && f !== anchor)
    if (lot) return 'Для поля «' + lot.label + '» выберите «Своё поле». Показатели партии зерна требуют поля «Культура».'
  }
  return ''
}

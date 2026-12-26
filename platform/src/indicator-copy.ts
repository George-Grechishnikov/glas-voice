import type { Indicator } from './position-data.ts'

// A fragment of a conversation is evidence, not a normalized field value.
// Keep the original wording in the expandable source and full export.
const ambiguous = new Map([
  ['Уточнить цену', 'Цена неясна'], ['Уточнить НДС', 'НДС неясен'],
  ['Уточнить место', 'Место неясно']
])
const explanations = new Map([
  ['Сверить сумму и единицу цены', 'Неясна сумма или единица цены'],
  ['Уточнить, за тонну или партию', 'Неясно, за тонну или партию'],
  ['Уточнить НДС', 'НДС не подтверждён'],
  ['Сверить по записи', 'Нет подтверждения'],
  ['Сверить время по записи', 'Время не подтверждено'],
  ['Уточнить дату и время', 'Дата или время неясны'],
  ['Сверить показатель', 'Показатель не подтверждён'],
  ['Требует уточнения', 'Неоднозначный фрагмент']
])

export function readingText(row: Indicator) {
  if (row.kind !== 'check') return row.text
  if (row.text.length>10 && row.clips.some(clip => clip.text.trim() === row.text.trim())) return 'Есть упоминание'
  return ambiguous.get(row.text) ?? row.text
}

export function readingNote(row: Indicator) {
  if (row.kind === 'empty' && /^(?:Уточнить|Узнать)/u.test(row.note)) return 'Нет данных'
  return explanations.get(row.note) ?? row.note
}

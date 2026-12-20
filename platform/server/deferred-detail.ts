import { norm, tradeNumbers } from './analysis-language.ts'
import { cropIds, questionTopic, unavailableMeasurement } from './conversation-patterns.ts'

// These are navigation hints scoped to one lot. They are never evidence for
// the CRM, and asking a question does not populate any of the values.
const topics = {
  offer: 'вид культуры',
  price: 'цена',
  tax: 'НДС',
  volume: 'объём',
  place: 'место отгрузки',
  quality: 'качество',
  grade: 'класс или сорт',
} as const
export type Detail = keyof typeof topics
type Coverage = {
  price?: number
  quoted?: boolean
  commonTax?: boolean
  tax?: boolean
  mass?: boolean
  pickup?: boolean
  grade?: number
  measure: ReadonlySet<string>
  deferred: Set<Detail>
  attempted: ReadonlySet<Detail>
}

const unavailable = /не (?:могу|получится) (?:(?:точно|пока|сейчас|сразу|вам) ){0,3}(?:подсказать|сказать|назвать|вспомнить|ответить)|не (?:скажу|подскажу|вспомню)|затрудняюсь|нет под рукой|под рукой нет|надо (?:уточнить|посмотреть)|не помню|не знаю|не в курсе|не мерил|не считали|не измеряли|не готов(?:а)? (?:сказать|назвать)|неизвестно/u
const skip = /пропустим|давай(?:те)? (?:лучше )?(?:дальше|пропустим)|идем дальше|следующий вопрос/u
const product = /культур|како\p{L}* (?:именно )?(?:вид|зерно)|что за вид|вид (?:зерна|масличн)|что .*продаете|что .*на продажу/u
const grade = /(?<!\p{L})(?:сорт|класс)/u

export function detail(question: string): Detail | undefined {
  const topic = questionTopic(question)
  if (topic === 'tax' || topic === 'price' || topic === 'place') return topic
  if (grade.test(question)) return 'grade'
  if (topic === 'quality' || /белок|анализ|влажност|клейковин|протеин/u.test(question)) return 'quality'
  if (topic === 'volume') return topic
  if (product.test(question)) return 'offer'
}

// Only an explicit answer about a product detail counts. Silence, a wrong
// business, an uncertain *number* and a request to stop need their own paths.
export function deferredDetail(question: string, answer: string) {
  if (!question || /[?]|не звон|не прода|перезвон|не занима|занят|неудобно|не слыш|не расслыш/u.test(answer)) return
  const field = detail(question)
  if (!field) return
  const last = answer.split(/[,;.!]\s*|\s+(?:но|а)\s+/u).findLast(part =>
    unavailable.test(part) || skip.test(part) || unavailableMeasurement(part))
  if (!last || tradeNumbers(last).length) return
  const named = detail(last)
  if (named === 'quality' || named === 'grade' || named === 'tax' || named === 'price') return named
  if (tradeNumbers(answer).length || field === 'offer' && cropIds(answer).length) return
  return field
}

const requests = {
  price: ['А сколько рублей хотите за тонну с места?', /за тонну|почем/u],
  tax: ['А НДС в эту сумму входит?', /ндс/u],
  volume: ['А сколько тонн есть на продажу?', /сколько тонн|объем/u],
  place: ['А откуда нам забирать?', /откуда|где .*заб|место отгрузки/u],
  quality: ['А что известно по качеству?', /качеств|анализ/u],
} as const

export function afterDeferral(lot: Coverage, justSkipped: boolean, pending?: string) {
  const fields = lot.deferred
  if (!fields.size) return
  const priced = !!lot.price || !!lot.quoted
  const known = {
    price: priced,
    tax: !priced || !!lot.tax || !!lot.commonTax,
    volume: !!lot.mass,
    place: !!lot.pickup,
    quality: !!lot.measure.size || !!lot.grade || fields.has('grade'),
  }
  const order = ['price', 'tax', 'volume', 'place', 'quality'] as const
  // An unrelated or clipped answer does not fill the CRM field. It also
  // must not put the same fallback on every subsequent turn.
  const next = order.find(key => !fields.has(key) && !lot.attempted.has(key) && !known[key])
  const names = [...fields].map(k => topics[k]).join(', ')
  const hint = 'Собеседник пока не может уточнить (' + names + '). Не возвращайся к этому и не требуй ответа.'
  const repeats = (s: string) => {
    const field = detail(norm(s))
    // A dispatch follow-up can ask for a district after a pickup point.
    // Avoid suppressing those specific questions due to an earlier attempt.
    return !!field && (fields.has(field) || field !== 'place' && lot.attempted.has(field))
  }
  if (!next) {
    const fallback = pending ? 'А сколько тонн ' + pending + ' есть на продажу?' : 'Спасибо, что рассказали. Всего доброго!'
    return { hint, repeats, goal: pending ? hint + ' Перейди к следующей партии, спроси её объём.' : hint + ' Поблагодари и попрощайся.',
      fallback, done: !pending, accepts: (s: string) => s === norm(fallback) }
  }
  const [ask, matches] = requests[next]
  const prefix = justSkipped && fields.size === 1 ? 'Можем позже созвониться. ' : ''
  const fallback = prefix && next === 'price' ? prefix + 'А сколько рублей за тонну с места?' : prefix + ask
  const goal = [hint, prefix && 'Коротко скажи, что эту деталь можно уточнить позже.',
    'Сейчас задай один вопрос своими словами. Тема — ' + topics[next] + (next === 'price' ? ' в рублях за тонну с места.' : '.'),
    'Без обещаний, дат и назначения перезвона.'].filter(Boolean).join(' ')
  const accepts = (s: string) => {
    if (s === norm(fallback)) return true
    if (!/^[^.!?]{3,88}\?$/u.test(s) || !matches.test(s) || detail(s) !== next) return false
    return !/не получ|без этого|важно|необходим|обязательн|уточните|подтверд|вы куп|позвон|перезвон|созвон|свяж|назовите|укажите|(?:^| )и /u.test(s) &&
      !tradeNumbers(s).length && !cropIds(s).length && !product.test(s) && !grade.test(s) &&
      !order.some(key => key !== next && requests[key][1].test(s))
  }
  return { hint, repeats, goal, fallback, accepts, done: false }
}

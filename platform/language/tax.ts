// The live conversation, the second listen and the CRM must agree on
// inclusion. A percentage alone is a rate, not a statement of inclusion.
const normalized = (s: string) => s.toLowerCase().replaceAll('ё', 'е').replace(/\s+/gu, ' ').trim()
const ambiguous = /не (?:знаю|уверен|помню|скажу|подскажу)|решим|уточн|неясно|(?:^|[\s,])(?:или|либо|наверное|может|возможно|вроде|если)(?!\p{L})/u

export function explicitlyNoTax(words: string) {
  return /^(?:(?:нет|ну|у нас)[, ]+)?(?:ндс нет|нет ндс|ндс отсутствует|без ндс)[.! ]*$/u.test(normalized(words))
}

// Keep the exact seller wording, including a rate if one was supplied.
const clause = /(?<!\p{L})(?:с (?:уч[её]том )?ндс|без (?:уч[её]та )?ндс|(?:включая|в том числе) ндс|ндс (?:\d{1,2}(?:[.,]\d+)?\s*(?:%|процент(?:ов|а)?) )?(?:в (?:цену|сумму|стоимость) )?(?:не )?(?:включ[её]н[оа]?|входит)|(?:не )?(?:включ[её]н[оа]?|входит) ндс|плюс ндс|ндс (?:сверху|отдельно))(?!\p{L})/iu
export function taxClause(text: string) {
  return clause.exec(text)?.[0]
}

export function declaredTax(text: string): boolean | undefined {
  const s = normalized(text)
    .replace(/ндс \d{1,2}(?:[.,]\d+)?\s*(?:%|процент(?:ов|а)?) (?=(?:не )?(?:включ|вход))/gu, 'ндс ')
    .replace(/ндс в (?:цену|сумму|стоимость) /gu, 'ндс ')
  if (ambiguous.test(s) || s.includes('?') && !/верно|правильно/u.test(s)) return
  const no = explicitlyNoTax(s) ||
    /(?:^|[^\p{L}])(?:без (?:учета )?ндс|ндс не (?:включ|вход)|не (?:включен[оа]?|входит) ндс|не облага|плюс ндс|ндс (?:сверху|отдельно)|сверх цены|не включен)/u.test(s)
  const yes = /(?:^|[^\p{L}])(?:с (?:учетом )?ндс|включая ндс|ндс (?:включ|входит)|(?<!не )(?:включен[оа]?|входит) ндс|в том числе ндс)|^включен[.!]?$/u.test(s)
  if (yes !== no) return yes
}

// A bare confirmation answers a single positive question. It cannot
// pick one side of an alternative or answer a negatively worded question.
export function asksInclusion(text: string) {
  const q = normalized(text).replace(/^а /u, '')
  if (/^(?:эта )?(?:цена|сумма|стоимость) включает (?:в себя )?ндс\?$/u.test(q)) return true
  if (/^(?:это|(?:эта )?(?:цена|сумма|стоимость)) с (?:учетом )?ндс\?$/u.test(q)) return true
  // The complement can precede or follow the verb. Strip a single
  // unqualified reference to the price, never a new amount or condition.
  const short = q.replace(/(?:^| )в (?:(?:эту|новую|указанную(?: вами)?) )?(?:цену|сумму|стоимость)(?= |\?)/u, '').trim()
  return /^(?:ндс (?:входит|включен)|(?:входит|включен) ндс)\?$/u.test(short)
}

export function shortTaxAnswer(text: string): boolean | undefined {
  const s = normalized(text)
  if (/^(?:да|(?:да[, ]+)?(?:входит|включен[оа]?))[.! ]*$/u.test(s)) return true
  if (/^(?:нет|(?:нет[, ]+)?не (?:входит|включен[оа]?))[.! ]*$/u.test(s)) return false
}

export function taxDirection(words: string, asked: boolean) {
  const s = normalized(words)
  if (s.includes('?') || ambiguous.test(s)) return
  const named = /ндс/u.test(s)
  if (named) return declaredTax(s)
  if (!asked) return
  const answer = shortTaxAnswer(s)
  if (answer != null) return answer
  // An answer may explicitly mention a percentage and an inclusion
  // verb. The percentage must be checked separately before it is saved.
  if (/^(?:да[, ]+)?\d+(?:[.,]\d+)?\s*(?:%|процент(?:а|ов)?) (?:вход(?:ят|ит)|включены?)[.! ]*$/u.test(s)) return true
  if (/^(?:нет[, ]+)?\d+(?:[.,]\d+)?\s*(?:%|процент(?:а|ов)?) не (?:вход(?:ят|ит)|включены?)[.! ]*$/u.test(s)) return false
}

// A damaged transcript may still expose a contradiction. Never use
// these partial signals as a positive source for a saved field.
export function taxSignal(text: string, asked: boolean) {
  const direction = taxDirection(text, asked)
  if (direction != null || !asked || text.includes('?')) return direction
  const s = normalized(text)
  const negative = /(?:не включ|не вход|исключен|сверх)/u.test(s)
  const positive = /(?<!не )(?:включен|вход(?:ит|ят))/u.test(s)
  if (positive !== negative) return positive
}

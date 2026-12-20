import { isolatedTurn, overlaps } from '../language/turn-audio.ts'
import { taxSignal } from '../language/tax.ts'
import { recognitionConflicts, type Fact, type Field } from '../shared.ts'
import { vat, type EvidenceText } from './analysis-field.ts'
import { currentLot } from './analysis-lot.ts'
import { compareReadings, norm, numericText, tradeNumbers } from './analysis-language.ts'
import { answerPrompt, sameCondition, statedRate } from './commercial.ts'
import { answered, citation, recordedReply } from './recorded-reply.ts'

const uncertain = /[?]|(?:^|[\s,])(?:вроде|надо|возможно|наверно|наверное|если|либо|или|около|примерно|может|не знаю|не помню|не уверен|уточн\p{L}*|будет|раньше|было|вместо|по другой)(?!\p{L})/u
const otherTerms = /достав|предлагали|доплат|скидк|суммарно|за (?:партию|машину|рейс)|обе партии|другая парти/u

// Unlike a bare «нет», an explicit statement of tax treatment is a
// seller fact. Check it on the incoming audio even if the agent subsequently
// confuses two crops. Never use that later agent line as a receipt.
export function statedTax(call: EvidenceText, at: number, field: Field, proof: Fact, own: string, anchors: string[]): Fact | undefined {
  const line = call.transcript[at], ask = call.transcript[at - 1]
  const mode = vat(String(proof.value))
  if (mode == null || !answered(call, at) || !currentLot(call.transcript, at, own, anchors) ||
      !sameCondition(field, line.text, ask.text) || otherTerms.test(norm(ask.text))) return
  const question = norm(answerPrompt(ask.text))
  if (!question.endsWith('?') || !/ндс/u.test(question) || !/ндс/iu.test(line.text)) return
  const rates = tradeNumbers(String(proof.value)).filter(n => n.unit === '%')
  const agrees = (text: string) => {
    const s = norm(text), numbers = tradeNumbers(text)
    return !uncertain.test(s) && !otherTerms.test(s) && vat(s) === mode &&
      s.match(/ндс/gu)?.length === 1 && numbers.length === rates.length && rates.length <= 1 &&
      numbers.every(n => n.unit === '%' && !n.superseded && n.value === rates[0]?.value)
  }
  const audio = recordedReply(call, line, agrees)
  if (audio) return { ...proof, audio, related: [citation(ask)] }
}

// The predicate («входят» / «не входят») describes inclusion. The
// percentage is a separate fact. A bare percentage proves neither mode.
function taxAnswer(text: string) {
  const s = numericText(text)
  if (!/^(?:(?:да|нет|ну)[ ,]+)?(?:ндс )?\d+(?:[.,]\d+)? (?:%|процент(?:ов|а)?) (?:не )?(?:вход(?:ит|ят)|включен[ыо]?)[.! ]*$/u.test(s)) return
  const nums = tradeNumbers(text)
  if (nums.length !== 1 || nums[0].unit !== '%' || nums[0].value < 0 || nums[0].value > 100) return
  const included = !s.includes('не ')
  if (included ? /^нет/u.test(s) : /^да/u.test(s)) return
  return { included, rate: nums[0].value }
}

function priceAndTax(text: string) {
  const clean = numericText(text)
  if (!/^(?:(?:да|ну)[ ,]+)?\d+(?:[.,]\d+)? (?:рублей|рубля|рубль|руб|₽)(?: за тонну)?[ ,;.]+(?:и )?ндс[ \-–—:]+\d+(?:[.,]\d+)? (?:%|процент(?:ов|а)?)[.! ]*$/u.test(clean)) return
  const nums = tradeNumbers(text)
  if (nums.length !== 2 || nums.some(n => n.shorthand || n.superseded) ||
      nums[0].role !== 'price' || nums[0].currency !== 'RUB' || nums[1].unit !== '%' ||
      nums[1].value < 0 || nums[1].value > 100) return
  return { price: nums[0].value, rate: nums[1].value }
}

// One uninterrupted exchange: quoted rate → question about inclusion →
// seller's answer → request to repeat → same full price with a named tax.
// The final percentage must also be present in the seller's earlier speech.
// Preserve a disputed normalisation, including its original timestamp.
export function taxRecap(call: EvidenceText, at: number, own: string, anchors: string[]): Fact | undefined {
  const lines = call.transcript
  const repeated = lines[at], recap = priceAndTax(repeated.text)
  if (!recap || at < 5) return
  const [basis, sale, ask, initial, repeat] = lines.slice(at - 5, at)
  const answer = taxAnswer(initial.text)
  if (!answer || ![at - 4, at - 2, at].every(i => answered(call, i) && currentLot(lines, i, own, anchors)) ||
      repeated.ms - sale.ms > 35000 || [basis, ask, repeat].some(l => otherTerms.test(norm(l.text))) ||
      !/^(?:а )?ндс (?:в (?:(?:эту|указанную) )?(?:цену|сумму) )?(?:входит|включен)\?$/u.test(norm(answerPrompt(ask.text))) ||
      !/повтор|сверим|продублир/iu.test(repeat.text) || tradeNumbers(repeat.text).length ||
      !statedRate('price', recap.price, sale.text, sale.text, answerPrompt(basis.text)) ||
      tradeNumbers(sale.text).length !== 1 || /ндс/iu.test(sale.text)) return
  const state = call.transcriptState!
  const span = isolatedTurn(call, initial.ms)!.span
  const conflicts = recognitionConflicts(call).filter(c => c.ms === initial.ms)
  const agrees = (text: string) => {
    const tax = taxAnswer(text)
    return tax?.included === answer.included && tax.rate === recap.rate
  }
  if (compareReadings(call).some(d => d.ms === initial.ms || d.ms === sale.ms) ||
      recognitionConflicts(call).some(c => c.ms === sale.ms) ||
      conflicts.some(c => c.source || !agrees(c.raw) || taxAnswer(c.normalized)?.included !== answer.included) ||
      !conflicts.length && !agrees(initial.text)) return
  const copies = state.gigaPass?.filter(g => overlaps(g, span))
  if (state.gigaStatus !== 'processed' || copies?.length !== 1 || copies[0].ms !== span.ms ||
      copies[0].endMs !== span.endMs || !agrees(copies[0].raw) ||
      taxAnswer(copies[0].text)?.included !== answer.included ||
      [...state.secondPass ?? [], ...state.focusedPass ?? []].some(g => overlaps(g, span) &&
        g.text.trim() && (taxSignal(g.text, true) === !answer.included ||
          tradeNumbers(g.text).some(n => n.unit === '%' && n.value !== recap.rate)))) return
  // An independent decoder may mishear the tax abbreviation. It must
  // still agree on the exact amount, currency, rate, and ordering.
  const audio = recordedReply(call, repeated, text => {
    const ns = tradeNumbers(text)
    return ns.length === 2 && ns[0].currency === 'RUB' && ns[0].value === recap.price &&
      ns[1].unit === '%' && ns[1].value === recap.rate && !uncertain.test(norm(text)) &&
      taxSignal(text, true) !== !answer.included
  })
  if (!audio || !state.gigaPass?.some(g => g.ms === repeated.ms && [g.text, g.raw].every(text => {
    const copy = priceAndTax(text)
    return copy?.price === recap.price && copy.rate === recap.rate
  }))) return
  return {
    ...citation(repeated), value: 'НДС ' + String(recap.rate).replace('.', ',') + '% ' + (answer.included ? 'включён' : 'не включён'),
    related: [sale, ask, initial, repeat].map(citation),
    audio: { ...audio, supersedesMs: initial.ms, clarification: 'tax_rate' }
  }
}

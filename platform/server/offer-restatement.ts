import type { Call, Fact } from '../shared.ts'
import type { Extraction } from './analysis.ts'
import { norm, numericText, tradeNumbers } from './analysis-language.ts'
import type { EvidenceText } from './analysis-field.ts'
import { currentLot } from './analysis-lot.ts'
import { answerPrompt, statedRate } from './commercial.ts'
import { answered, citation, recordedReply } from './recorded-reply.ts'
import { answersCurrency, bareRate, rubles } from './currency-reply.ts'

export function currencyReply(call: EvidenceText, at: number) {
  return answersCurrency(call.transcript[at - 1], call.transcript[at])
}

// Price, basis and currency can be spread across two consecutive answers.
// Each answer must be independently audible and belong to this same lot.
export function priceWithCurrency(call: EvidenceText, at: number, proof: Fact, own: string, anchors: string[]): Fact | undefined {
  const lines = call.transcript
  const sale = lines[at], ask = lines[at - 1], unit = lines[at + 2]
  if (typeof proof.value !== 'number' || proof.quote !== sale.text.trim() || !currencyReply(call, at + 2) ||
      !answered(call, at) || !answered(call, at + 2) || !currentLot(lines, at, own, anchors) ||
      !currentLot(lines, at + 2, own, anchors) || unit.ms - sale.ms > 15000) return
  const question = answerPrompt(ask.text)
  const value = proof.value
  const amount = (text: string) => bareRate(text, question) === value
  const audio = recordedReply(call, sale, amount)
  if (!audio || !recordedReply(call, unit, rubles)) return
  return { ...proof, audio: { ...audio, clarification: 'currency' }, related: [ask, lines[at + 1], unit].map(citation) }
}

// A summary may repeat the same rouble amount without the earlier unit.
// Keep the original seller quote in the proposal only. The normal verifier
// still checks all later corrections, lot boundaries and conflicting ASR.
export function repeatsRate(call: Call, fields: Extraction['fields'], line: number, value: number): boolean {
  const prior = fields.findLast(f => f.field === 'price')
  if (prior?.value !== value) return false
  const { source } = prior
  if (!source || source.line >= line) return false
  const lines = call.transcript
  const original = lines[source.line], repeat = lines[line], prompt = lines[source.line - 1]
  if (original?.speaker !== 'user' || original.source === 'local' || original.text.trim() !== source.quote ||
      repeat?.speaker !== 'user' || repeat.source === 'local' ||
      prompt?.speaker !== 'assistant' || prompt.source === 'local') return false
  const question = answerPrompt(prompt.text)
  if (!statedRate('price', value, original.text, source.quote, question)) return false
  // The same price checks must accept both quotes under the original
  // question. Never lend its unit to a changed amount or basis.
  if (!statedRate('price', value, repeat.text, repeat.text, question) ||
      /вместо|исправ|поправ|ошиб|передум|другая парти|итого|всего|(?:^|\s)(?:нет|или|либо)(?!\p{L})/u.test(norm(repeat.text))) return false
  const numbers = tradeNumbers(repeat.text)
  const prices = numbers.filter(n => n.role === 'price')
  if (prices.length !== 1 || prices[0].currency !== 'RUB' || prices[0].unit !== 'missing' ||
      numbers.some(n => n.shorthand || n.superseded)) return false
  if (numbers.length > 1) {
    const quantity = numbers.find(n => n.role === 'volume')
    const tax = numbers.find(n => n.role === 'percent')
    const weight = fields.findLast(f => f.field === 'volume' && f.source && f.source.line < line)
    const namedTax = tax && /ндс\s*[-–—:]?\s*\d+(?:[.,]\d+)?\s*(?:%|процент)/u.test(numericText(repeat.text))
    if (numbers.length !== 2 || !namedTax && !(quantity?.unit === 't' && quantity.value === weight?.value)) return false
  }
  // Restrict retention to a requested recap. A new counteroffer must
  // stand on its own evidence even when its digits happen to match.
  const before = lines[line - 1]
  return before?.speaker === 'assistant' && before.source !== 'local' &&
    /повтор|продублир|подтверд|сверим/iu.test(before.text) &&
    !/цен[ау]|достав|предлага|ставк|отгруз|за тонну/iu.test(before.text)
}

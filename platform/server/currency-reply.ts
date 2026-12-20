import { norm, numericText, tradeNumbers } from './analysis-language.ts'
import { answerPrompt, statedRate } from './commercial.ts'

type Turn = { speaker: string, text: string, source?: string }

export function rubles(text: string) {
  return /^(?:(?:да|ну)[, ]+)?(?:(?:в )?(?:российских )?рублях|(?:российские )?рубли|рублей|₽)[.! ]*$/u.test(norm(text))
}

export function answersCurrency(prompt: Turn | undefined, reply: Turn | undefined) {
  return prompt?.speaker === 'assistant' && !prompt.source && reply?.speaker === 'user' && !reply.source &&
    /^(?:(?:а|уточните|подскажите)[, ]+)?(?:в какой валюте(?: (?:это|цена|сумма|расчет))?|(?:цена|сумма) в какой валюте|(?:это )?в рублях)[?]$/u.test(norm(prompt.text)) &&
    rubles(reply.text)
}

export function bareRate(text: string, question: string) {
  if (!question.endsWith('?') || tradeNumbers(question).length ||
      /(?:за |на )(?:килограмм|кг)|достав|предлагали|доллар|евро|либо|или |или\?|валют|ндс/iu.test(question) ||
      !/^(?:(?:ну|да)[ ,]+)?\d+[.! ]*$/u.test(numericText(text))) return
  const [amount] = tradeNumbers(text)
  if (amount && statedRate('price', amount.value, text, text, question, 'RUB')) return amount.value
}

// For planning the next question only. Storage has additional constraints
// on timestamps, independent recognition and the identity of the lot.
export function currencyCompletion(turns: readonly Turn[], at: number) {
  const ask = turns[at - 3], sale = turns[at - 2]
  if (ask?.speaker !== 'assistant' || ask.source || sale?.speaker !== 'user' || sale.source ||
      !answersCurrency(turns[at - 1], turns[at])) return
  return bareRate(sale.text, answerPrompt(ask.text))
}

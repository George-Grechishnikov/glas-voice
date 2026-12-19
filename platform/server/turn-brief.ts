import { norm, numericText } from './analysis-language.ts'
import { cropMentions, describe, questionTopic, type Spoken } from './conversation-patterns.ts'

export const topics = {
  message: 'связь', time: 'перезвон', opening: 'начало разговора', check: 'сверка', tax: 'НДС', price: 'цена',
  volume: 'объём', place: 'точка вывоза', quality: 'качество', offer: 'что продают', other: 'уточнение'
}

// Keep seller evidence verbatim. Replace our old leading questions with
// their subjects, never with inferred answers. The transport appends the
// current turn once, even when it came in several recognition segments.
export function makeBrief(history: readonly Spoken[], words: string, question: string, ctx: ReturnType<typeof describe>, amount?: number) {
  if (!words.trim()) return
  let end = history.length, tail = ''
  while (end && tail.length < words.length && history[end - 1].speaker === 'user')
    tail = (history[--end].text + ' ' + tail).trim()
  if (tail !== words.trim()) return
  const names = new Map<number, string>()
  const past: string[][] = []
  let last = '', subject = '', active = ''
  for (const entry of history.slice(0, end)) {
    const text = entry.text
    const crops = cropMentions(text)
    if (entry.speaker === 'assistant') {
      const topic = questionTopic(text)
      const references = crops.flatMap(c => names.has(c.id) ? [names.get(c.id)!] : [])
      if (references.length === 1) active = references[0]
      if (references.length > 1) active = ''
      // Repeated short ASR repair prompts don't change the party or terms.
      const repair = /^(?:какую сумму|какую цифру|что именно|повторите|не расслышал|как вы сказали)/iu.test(text)
      if (!last || text.includes('?') && topic !== 'other' && !repair) {
        last = text
        subject = topics[topic] + (active ? ' · ' + active : '')
        if (/за тонну/iu.test(text)) subject += ' за тонну'
        if (/с места|самовывоз|сами забер|с вашего склада|со склада/iu.test(text)) subject += ' с места'
        if (/с доставк/iu.test(text)) subject += ' с доставкой'
      }
      continue
    }
    for (const c of crops) if (!names.has(c.id)) names.set(c.id, c.word)
    past.push([subject, text])
    last = ''
    subject = ''
  }
  for (const c of cropMentions(words)) if (!names.has(c.id)) names.set(c.id, c.word)
  const waiting = [...names].flatMap(([id, name]) => ctx.discussed.has(id) ? [] : [name])
  const corrected = ctx.flags.has('correct') ? words.split(/(?:…|\s)(?:стоп|нет|точнее|вернее|поправлюсь)[,.… ]+/iu) : []
  const fragment = corrected.length > 1 ? corrected.at(-1)?.split(/, [^,]*не меняйте/iu)[0] : undefined
  const data = {
    'Ранее [тема, слова собеседника]': past,
    'Упоминали без разбора': waiting.length ? waiting : undefined,
    'В фокусе': active || undefined,
    'Фрагмент с поправкой': fragment && numericText(fragment),
    'Только для вопроса о цене, рублей за тонну': amount,
    'Числа из слов продавца для сверки': /продам только|на продажу только|частями|если заберете все|процент|%/u.test(norm(words)) ? numericText(words) : undefined,
    'Последний вопрос': ctx.topic === 'check' && ctx.flags.has('number') ? subject : question || last || undefined
  }
  const brief = JSON.stringify(data)
  if (brief.length <= 12000) return brief
}

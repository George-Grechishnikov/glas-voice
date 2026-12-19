import { maleVoice, type CampaignVoice } from '../shared.ts'
import { norm, tradeNumbers, spokenTonnes } from './analysis-language.ts'
import { cropMentions } from './conversation-patterns.ts'

// Only an open clarification is safe when speech recognition lost part of a
// list. Limit content words to what the caller said, even for an unfamiliar
// product outside the crop dictionary. Never read a proposal aloud to see
// whether the seller will agree with it.
const clarifyingWords = new Set(('а и про по с в из за кроме еще это я вы вас мне там что какие какую как у ' +
  'до перед ним ней ними нее него этого было были остальные другие другую названия назвали ' +
  'название культуры культуру сказали говорили перечислили упомянули повторите пожалуйста ' +
  'не только вместе раз можете повторить').split(' '))
const clarifyingVerbs = ['расслышал', 'услышал', 'пропустил', 'понял', 'разобрал']
export function safeClarification(text: string, heard: ReturnType<typeof cropMentions>, voice: CampaignVoice) {
  const phrase = norm(text)
  const fallback = 'А что ещё вы назвали?'
  if (!/^[а-я ,—–-]+\?$/u.test(phrase) || !/(?:^| )(?:что|какие|какую) /u.test(phrase) ||
    !/(?:еще|кроме|перед |друг|остальн|до )/u.test(phrase)) return fallback
  const verbs = maleVoice(voice) ? clarifyingVerbs : clarifyingVerbs.map(word => word + 'а')
  for (const token of phrase.match(/[а-я]+/gu) ?? []) {
    if (clarifyingWords.has(token) || verbs.includes(token)) continue
    const crop = cropMentions(token)[0]
    if (!crop || !heard.some(c => c.id === crop.id)) return fallback
  }
  return text
}

// Keep the mass attached to its unit through the final speech guard.
// If the generator interpreted it as money, recover only the seller's number.
export function massQuestion(words: string) {
  const { value } = tradeNumbers(words)[0]
  const form = new Intl.PluralRules('ru').select(value)
  const unit = form === 'one' ? 'тонна' : form === 'few' || form === 'other' ? 'тонны' : 'тонн'
  const amount = spokenTonnes(String(value)).replace(/^\p{Ll}/u, c => c.toUpperCase()).replace('.', ',')
  return amount + ' ' + unit + ', верно?'
}

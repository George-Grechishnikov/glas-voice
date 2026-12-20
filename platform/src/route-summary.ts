import type { CallRoute, Config } from '../shared.ts'

// Describe only the published resources. A disabled connector in a draft
// must never look like an external action that will run during this call.
type Resources = {
  knowledge: Pick<Config['knowledge'], 'length'>
  tools: Pick<Config['tools'][number], 'enabled' | 'trigger'>[]
}
const list = new Intl.ListFormat('ru')

export function routeSummary(route: CallRoute, config: Resources, server = false) {
  const giga = route === 'giga' || route === 'giga-speechkit'
  const external = route === 'speechkit' || route === 'realtime'
  const knowledge = config.knowledge.length > 0
  const live = config.tools.some(t => t.enabled && t.trigger !== 'after')
  const after = config.tools.some(t => t.enabled && t.trigger === 'after')
  const available: string[] = []
  const skipped: string[] = []

  if (knowledge) (giga ? skipped : available).push('поиск по базе знаний')
  if (live) (external ? available : skipped).push('REST во время разговора')
  if (after) (external ? available : skipped).push('webhook после звонка')

  const analysis = giga
    ? (server ? 'Сервер' : 'Mac') + ' разберёт разговор по полям кампании. Спорные значения останутся на проверке.'
    : route === 'yandex'
      ? 'Яндекс разберёт текст по полям кампании.'
      : 'OpenAI разберёт текст по полям кампании при доступе к Responses API.'

  const support = giga
    ? 'Поиск по базе знаний и внешние действия здесь недоступны.'
    : route === 'yandex'
      ? 'Поддерживается поиск по базе знаний. Внешние действия недоступны.'
      : 'Поддерживаются база знаний, REST и webhook.'
  const alternative = live || after ? 'режим с OpenAI Realtime' : 'режим с YandexGPT или OpenAI Realtime'
  const warning = skipped.length
    ? 'В этом режиме пропускаем ' + list.format(skipped) + '.' +
      (server ? '' : ' Чтобы использовать все настройки, выберите ' + alternative + '.')
    : ''
  return { analysis, available: list.format(available), warning, support }
}

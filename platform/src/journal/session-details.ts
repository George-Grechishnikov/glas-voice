import { isCampaignVoice, profileName as profile, recognitionReview, type Call } from '../../shared.ts'
import { distribution, samples } from '../../voice-statistics.ts'
import { count, duration, pretty } from './presentation.ts'

const endReasons: Record<string, string> = {
  gigaam_unavailable: 'GigaAM-v4 недоступен локально', gigaam_error: 'Ошибка распознавания GigaAM-v4',
  gigachat_unavailable: 'GigaChat Pro недоступен', gigachat_failed: 'Ошибка ответа GigaChat Pro',
  giga_route_conflict: 'Несовместимые настройки теста GigaChat',
  yandex_dialog_unavailable: 'YandexGPT недоступен', yandex_dialog_failed: 'Ошибка ответа YandexGPT',
  speechkit_unavailable: 'Распознавание SpeechKit недоступно', speechkit_error: 'Ошибка распознавания SpeechKit',
  phone_closed: 'Линия закрыта со стороны телефона', silence: 'Тишина на линии', timeout: 'Истекло время ожидания'
}

function describeAnalysis(call: Call, giga: boolean) {
  if (call.analysis?.localBackup) return call.analysis.status === 'failed'
    ? 'Облачный разбор не завершился. Данные сверены локально и оставлены на проверку.'
    : 'Выполнен локальный разбор без отправки текста на проверку в облако.'
  if (call.analysis?.model === 'local-evidence-v1') {
    return call.analysis.status === 'completed' ? 'Локальная сверка.' : 'Ошибка локальной сверки.'
  }
  if (giga) return 'Облачный разбор отключён.'
  if (call.analysis?.status === 'completed') {
    return (call.yandexOnly ? 'Яндекс' : 'OpenAI') + ' завершил разбор текста.'
  }
  if (call.analysis?.status === 'failed') {
    return 'Ошибка разбора текста в ' + (call.yandexOnly ? 'Яндексе' : 'OpenAI') + '.'
  }
  return call.ended && call.status === 'answered' ? 'Нет данных об облачном разборе.' : ''
}

export function describeRoute(call: Call) {
  const metrics = call.metrics
  const gigaSpeechkit = !!call.gigaSpeechkit, giga = gigaSpeechkit || !!call.giga
  const localRescue = Array.isArray(metrics.localSttTurns)
  const backup = gigaSpeechkit ? 'GigaAM-v4' : 'Whisper'
  // The endpoint in the current test selector need not match a historic call.
  const localVoice = isCampaignVoice(call.profile)
  const voiceLabel = profile(call.profile)
  const speechkit = gigaSpeechkit || !giga && (call.yandexOnly || localVoice && (Array.isArray(metrics.speechkitFinalMs) ||
    typeof metrics.speechkitReadyMs === 'number' || String(metrics.inputTranscription).includes('SpeechKit')))
  const recognizer = gigaSpeechkit ? 'SpeechKit' : giga ? 'GigaAM-v4' : metrics.localSttFromStart ? 'Whisper локально' : localRescue ? 'SpeechKit и локальный Whisper' : 'SpeechKit'
  const dialogue = giga ? 'GigaChat Pro' : call.yandexOnly ? 'YandexGPT' : 'OpenAI Realtime'
  const route = (giga || speechkit ? recognizer + ' → ' : '') + dialogue + ' → ' + voiceLabel
  const analysisSummary = describeAnalysis(call, giga)
  return { gigaSpeechkit, giga, localRescue, backup, localVoice, voiceLabel, speechkit, route, analysisSummary }
}

type DetailContext = {
  call: Call
  metrics: Call['metrics']
  route: ReturnType<typeof describeRoute>
  technical: [label: string, value: string][]
  delays: (label: string, values: unknown) => void
}

// Build the technical report only when its tab is visible.
export function technicalDetails(call: Call, route: DetailContext['route']) {
  const technical: [string, string][] = []
  if (call.metrics.transport === 't2') {
    const { t2Dialing, t2Alerting, t2DialMs } = call.metrics
    technical.push(['Телефония', 'SIM Т2 · iPhone по Bluetooth HFP'])
    if (t2Dialing === true) technical.push(['Набор на iPhone', 'Подтверждён'])
    if (t2Alerting === true) technical.push(['Сигнал вызова', 'Сеть подтвердила вызов'])
    else if (call.status === 'no_answer') technical.push(['Сигнал вызова', 'Вызов не подтверждён'])
    if (typeof t2DialMs === 'number' && Number.isFinite(t2DialMs) && t2DialMs >= 0)
      technical.push([call.status === 'answered' ? 'От набора до ответа' : 'Длительность набора', pretty(t2DialMs / 1000, 3) + ' с'])
  }
  function delays(label: string, values: unknown) {
    const stat = distribution(samples(values))
    if (stat) technical.push([label, count(stat.n, 'замер', 'замера', 'замеров') + ' · медиана ' + pretty(stat.median) + ' мс · P90 ' + pretty(stat.p90) + ' мс'])
  }
  const context = { call, route, metrics: call.metrics, technical, delays }
  conversationDetails(context)
  recognitionDelays(context)
  providerDelays(context)
  deliveryDelays(context)
  networkDetails(context)
  recognitionDetails(context)
  synthesisDetails(context)
  analysisDetails(context)
  sessionDetails(context)
  return technical
}

function conversationDetails({ technical, route: info, metrics }: DetailContext) {
  const { giga, speechkit, localVoice, route } = info
  if (giga || speechkit || localVoice && typeof metrics.dialogModel === 'string') technical.push(['Диалог', route])
  if (typeof metrics.dialogModel === 'string') technical.push(['Модель диалога', metrics.dialogModel])
  if (typeof metrics.localModelVersion === 'number' && typeof metrics.localModelMatches === 'number') {
    technical.push(['Модель выбора следующего шага', 'Версия ' + metrics.localModelVersion])
    technical.push(['Похожие ситуации из разметки', String(metrics.localModelMatches)])
  }
  const { contextTurns, styleMatches, subjectMatches, unclearLists } = metrics
  if (giga && typeof metrics.styleDialogs === 'number' && typeof metrics.styleReplies === 'number') {
    technical.push(['Профиль разговора', metrics.styleDialogs + ' диалогов · ' + metrics.styleReplies + ' ответов'])
    if (typeof metrics.deadlineAnswers === 'number') technical.push(['Вопросы при задержке GigaChat', String(metrics.deadlineAnswers)])
    if (typeof metrics.localClarifications === 'number') technical.push(['Уточнения без ожидания модели', String(metrics.localClarifications)])
    if (typeof metrics.pauseCount === 'number') technical.push(['Междометия', metrics.pauseCount + ' · задержка считается до содержательного ответа'])
    if (typeof metrics.contextLibrary === 'number' && typeof metrics.contextExamples === 'number')
      technical.push(['Примеры в запросах GigaChat', metrics.contextLibrary ?
        metrics.contextExamples + ' из ' + metrics.contextEligible + ' подходящих реплик · по исправлениям ' + metrics.contextRevisions +
        (typeof metrics.contextExtension === 'number' ? ' · из диалогов 51–100 ' + metrics.contextExtension : '') :
        'Нет проверенной библиотеки'])
    if (typeof metrics.similarSituations === 'number' && typeof metrics.situationsConsidered === 'number')
      technical.push(['Подсказки по похожим ситуациям', metrics.indexedDialogs ?
        metrics.similarSituations + ' из ' + metrics.situationsConsidered + ' подходящих реплик' : 'Индекс не загружен'])
  }
  if ((giga || speechkit) && typeof contextTurns === 'number' && contextTurns > 0 && typeof subjectMatches === 'number') {
    const ofTurns = (n: number) => n + ' из ' + count(contextTurns, 'хода', 'ходов', 'ходов')
    if (typeof styleMatches === 'number') technical.push(['Прогноз формы ответа', ofTurns(styleMatches)])
    technical.push(['Подсказка темы вопроса', ofTurns(subjectMatches)])
    if (!giga && typeof metrics.styleHints === 'number') technical.push(['Пример из базы диалогов', ofTurns(metrics.styleHints)])
    if (typeof metrics.guardedTurns === 'number') technical.push(['Замена ответа до озвучки', ofTurns(metrics.guardedTurns)])
    if (typeof unclearLists === 'number' && unclearLists > 0) technical.push(['План уточнить список культур', ofTurns(unclearLists)])
  }
  if (typeof metrics.introDuplicatesRemoved === 'number' && metrics.introDuplicatesRemoved > 0)
    technical.push(['Пропущено повторов во вступлении', String(metrics.introDuplicatesRemoved)])
  if (typeof metrics.questionDuplicatesRemoved === 'number' && metrics.questionDuplicatesRemoved > 0)
    technical.push(['Пропущено повторных вопросов', String(metrics.questionDuplicatesRemoved)])
  if (typeof metrics.introCutMs === 'number') technical.push(['Перебили вступление', pretty(metrics.introCutMs / 1000, 2) + ' с · ' + (metrics.introHintError ? 'Ошибка подсказки' : 'Подсказка отправлена')])
  if (typeof metrics.inputTranscription === 'string') technical.push(['Распознавание речи', metrics.inputTranscription])
}

function recognitionDelays({ technical, route, metrics, delays }: DetailContext) {
  const { giga, gigaSpeechkit, speechkit } = route
  if (giga && !gigaSpeechkit) {
    if (typeof metrics.gigaamReadyMs === 'number') technical.push(['Подготовка GigaAM-v4 до набора', pretty(metrics.gigaamReadyMs) + ' мс'])
    delays('Пауза для определения конца речи', metrics.gigaamEndpointMs)
    delays('От обнаружения паузы до результата GigaAM-v4', metrics.gigaamFinalMs)
    if (typeof metrics.gigaamEmpty === 'number') technical.push(['GigaAM-v4 · без распознанных слов', String(metrics.gigaamEmpty)])
    if (typeof metrics.gigaamIssue === 'string') technical.push(['Код ошибки распознавания', metrics.gigaamIssue])
  }
  if (speechkit) {
    if (typeof metrics.speechkitReadyMs === 'number') technical.push(['Подключение SpeechKit до набора', pretty(metrics.speechkitReadyMs) + ' мс'])
    delays('Пауза для определения конца речи', metrics.speechkitEndpointMs)
    delays('От обнаружения паузы до результата SpeechKit', metrics.speechkitFinalMs)
    delays('От определения конца речи до выбора локального ответа', metrics.speechkitHandoffMs)
    delays('Разница отметок конца фразы локально и в SpeechKit', metrics.speechkitCursorLagMs)
  }
}

function providerDelays({ technical, route, call, metrics, delays }: DetailContext) {
  const { giga } = route
  if (giga) {
    const requests = Array.isArray(metrics.gigaTimings) ? metrics.gigaTimings : []
    if (requests.length) {
      const done = requests.filter(t => typeof t?.doneMs === 'number').length
      const cancelled = requests.filter(t => t?.issue === 'cancelled').length
      const errors = requests.filter(t => t?.issue && t.issue !== 'cancelled')
      const codes = new Set(errors.map(t => t.http).filter(x => Number.isInteger(x) && x >= 400))
      technical.push(['Запросы к GigaChat Pro', [
        'Завершено ' + done + ' из ' + requests.length, cancelled ? 'прервано ' + cancelled : '',
        errors.length ? 'ошибок ' + errors.length : '', ...Array.from(codes, code => 'HTTP ' + code)
      ].filter(Boolean).join(' · ')])
      delays('От запроса до заголовков ответа GigaChat Pro', requests.map(t => t?.headersMs))
      const sockets = requests.filter(t => typeof t?.reusedSocket === 'boolean')
      if (sockets.length) {
        const reused = sockets.filter(t => t.reusedSocket).length
        const warm = sockets.filter(t => !t.reusedSocket && t.tlsReadyMs === 0).length
        technical.push(['Соединения GigaChat Pro', 'Повторно использовано ' + reused + ' из ' + sockets.length + ' · готово заранее ' + warm])
        delays('Ожидание нового соединения GigaChat Pro', sockets.map(t => t.tlsReadyMs))
      }
    }
    const first = samples(requests.map(t => t?.firstTextMs))
    delays('От запроса до первого текста GigaChat Pro', first.length ? first : metrics.firstTextMs)
    delays('От запроса до конца ответа GigaChat Pro', requests.map(t => t?.doneMs))
  } else {
    delays(call.yandexOnly ? 'От запроса до первого текста YandexGPT' : 'От запроса до первого текста OpenAI', metrics.firstTextMs)
  }
  if (call.yandexOnly && Array.isArray(metrics.yandexTimings)) {
    const waits = samples(metrics.yandexTimings.map(t => t?.tlsReadyMs))
    if (waits.length) technical.push(['Ожидание нового соединения с YandexGPT', 'До ' + pretty(Math.max(...waits)) + ' мс после запроса'])
  }
}

function deliveryDelays({ route, metrics, delays }: DetailContext) {
  const { backup } = route
  const device = metrics.transport === 't2' ? 'аудиомосте' : 'АТС'
  for (const [field, label] of [
    ['speakerCheckMs', 'Сравнение голоса после накопления звука'],
    ['localSttMs', 'Ожидание распознавания локально'],
    ['localSttEndToFinalMs', 'От обнаружения паузы до результата ' + backup],
    ['ordinaryPacketToAckMs', 'От получения последнего пакета речи до подтверждения первого звука на ' + device],
    ['clarificationMs', 'Переспрос после нераспознанной реплики'],
    ['toolVoiceMs', 'Ответы с внешними запросами · от конца речи до звука на ' + device],
    ['bargeClearMs', metrics.bargeClock === 'pbx_packet_received' ? 'От получения звука до подтверждения сброса на ' + device : 'От начала перебивания до подтверждения сброса на ' + device]
  ] as const) delays(label, metrics[field])
}

function networkDetails({ technical, metrics }: DetailContext) {
  for (const [side, label] of [['handset', 'На телефоне'], ['pbx', 'На АТС']]) {
    const reports = metrics[side + 'Reports'], jitter = metrics[side + 'PeakJitterMs'], loss = metrics[side + 'PeakLossPct']
    if (typeof reports !== 'number') continue
    if (reports > 0 && typeof jitter === 'number' && typeof loss === 'number') {
      technical.push([label + ' · пик джиттера', pretty(jitter, 1) + ' мс'])
      technical.push([label + ' · пик потерь за интервал', pretty(loss, 2) + ' %'])
    } else technical.push([label + ' · качество связи', 'Нет отчётов RTCP'])
  }
  if (typeof metrics.pbxAckGaps === 'number' && typeof metrics.pbxMaxAckMs === 'number') {
    technical.push([metrics.transport === 't2' ? 'Подтверждения аудиомоста дольше 60 мс' : 'Подтверждения АТС дольше 60 мс', pretty(metrics.pbxAckGaps) + ' · максимум ' + pretty(metrics.pbxMaxAckMs) + ' мс'])
  }
  if (Array.isArray(metrics.recordingInputHoles)) {
    const holes = metrics.recordingInputHoles.flatMap(r => Number.isFinite(r?.ms) && Number.isFinite(r.endMs) && r.endMs > r.ms ? [r.endMs - r.ms] : [])
    technical.push(['Разрывы входящей дорожки дольше 40 мс', holes.length ?
      count(holes.length, 'разрыв', 'разрыва', 'разрывов') + ' · максимум ' + pretty(Math.max(...holes)) + ' мс · всего ' +
      pretty(holes.reduce((sum, n) => sum + n, 0)) + ' мс. В записи на этих участках тишина. Потеря слов не установлена.' :
      'Не обнаружены'])
  }
  if (typeof metrics.transcriptTailMs === 'number') technical.push(['Возможен обрыв последней реплики', 'Начало · ' + duration(metrics.transcriptTailMs)])
}

function recognitionDetails({ technical, route, call, metrics }: DetailContext) {
  const { localRescue, gigaSpeechkit, backup } = route
  if (Array.isArray(metrics.speechkitLateTurns) && metrics.speechkitLateTurns.length) {
    technical.push(['Медленные реплики SpeechKit, которые подхватил резерв', String(metrics.speechkitLateTurns.length)])
    if (typeof metrics.speechkitLateConflicts === 'number')
      technical.push(['Расхождения в числах с поздним ответом SpeechKit', String(metrics.speechkitLateConflicts)])
    if (Array.isArray(metrics.speechkitLateAcks)) technical.push(['Запоздалые ответы без повторной озвучки', String(metrics.speechkitLateAcks.length)])
  }
  if (Array.isArray(metrics.sttConflicts) && metrics.sttConflicts.length)
    technical.push(['Расхождения в числах при распознавании', String(metrics.sttConflicts.length) + ' · осталось сверить ' + recognitionReview(call, call.result).pending.length])
  if (localRescue && Array.isArray(metrics.localSttTurns)) {
    technical.push(['Фрагменты с распознаванием локально', String(metrics.localSttTurns.length)])
    technical.push([gigaSpeechkit ? 'Резерв GigaAM-v4' : 'Локальный резерв', metrics.localSttTurns.length ? 'Номера реплик · ' + metrics.localSttTurns.join(', ') : 'Активирован, без завершённых реплик'])
    if (Array.isArray(metrics.localSttRepairedTurns)) technical.push(['Реплики, восстановленные после пропуска SpeechKit', metrics.localSttRepairedTurns.join(', ')])
    if (typeof metrics.localSttRepairTimeouts === 'number') technical.push(['Реплики, которые модуль не успел распознать', String(metrics.localSttRepairTimeouts)])
    if (typeof metrics.localSttReused === 'number') technical.push(['Реплик с ранним расчётом', String(metrics.localSttReused)])
    if (typeof metrics.localSttEmpty === 'number') technical.push([backup + ' · без распознанных слов', String(metrics.localSttEmpty)])
  }
  if (!metrics.localSttFromStart && typeof metrics.speechkitEmpty === 'number') technical.push(['SpeechKit · без распознанных слов', String(metrics.speechkitEmpty)])
  if (typeof metrics.weakEmpty === 'number') technical.push(['Слабые звуки без слов, пропущенные без перебивания', String(metrics.weakEmpty)])
  if (typeof metrics.weakWords === 'number' && metrics.weakWords) technical.push(['Тихие реплики, принятые по расшифровке', String(metrics.weakWords)])
  if (typeof metrics.inputExpandedMs === 'number') technical.push(['Ослабление тихого фона', pretty(metrics.inputExpandedMs / 1000, 1) + ' с'])
  if (metrics.speakerMode === 'local') {
    technical.push(['Голос собеседника', metrics.speakerRefs === 2 ? 'Закреплён по двум репликам' : metrics.speakerRefs === 1 ? 'Предварительный, одна реплика' : 'Мало чистой речи'])
    technical.push(['Фрагменты с непохожим голосом', String(metrics.speakerRejected ?? 0)])
    technical.push(['Сомнительные фрагменты без перебивания', String(metrics.speakerUncertain ?? 0)])
  } else if (metrics.speakerMode === 'level') technical.push(['Сравнение голоса', 'Недоступно. Работает фильтр звука.'])
  if (typeof metrics.speechkitUncertain === 'number' && metrics.speechkitUncertain) technical.push(['Реплики с неполным звуком', String(metrics.speechkitUncertain)])
  if (typeof metrics.speechkitIssue === 'string') technical.push(['Код ошибки распознавания', metrics.speechkitIssue])
}

function synthesisDetails({ technical, metrics }: DetailContext) {
  if (typeof metrics.ttsModel === 'string') technical.push(['Синтез речи', metrics.ttsModel])
  if (typeof metrics.ttsTempo === 'number') technical.push(['Темп речи', pretty(metrics.ttsTempo, 2) + '×'])
  if (typeof metrics.ttsWarmupMs === 'number') technical.push(['Прогрев до набора', pretty(metrics.ttsWarmupMs / 1000, 2) + ' с'])
  if (typeof metrics.ttsCacheHits === 'number') technical.push(['Фраз из кэша', pretty(metrics.ttsCacheHits)])
  const synthesis = distribution(samples(metrics.ttsSynthesisMs))
  if (synthesis) technical.push(['Синтез без кэша', count(synthesis.n, 'фраза', 'фразы', 'фраз') + ' · медиана ' + pretty(synthesis.median) + ' мс · P90 ' + pretty(synthesis.p90) + ' мс'])
  if (typeof metrics.ttsCharacters === 'number') technical.push(['Символов для синтеза', pretty(metrics.ttsCharacters)])
  if (typeof metrics.ttsStreams === 'number') technical.push(['Потоков синтеза', pretty(metrics.ttsStreams)])
  if (typeof metrics.reasoningEffort === 'string') technical.push(['Режим рассуждения', metrics.reasoningEffort])
}

function analysisDetails({ technical, route, call }: DetailContext) {
  const { giga, speechkit, analysisSummary } = route
  if (giga) technical.push(['Разбор текста', analysisSummary])
  else if (call.analysis) {
    const { model, http, status, tokens } = call.analysis
    technical.push([call.yandexOnly ? 'Разбор текста в Яндексе' : 'Разбор текста в OpenAI', [status === 'completed' ? 'Выполнен' : 'Ошибка', http ? 'HTTP ' + http : '', model].filter(Boolean).join(' · ')])
    if (tokens != null) technical.push(['Токенов на разбор', pretty(tokens)])
  } else if (speechkit && analysisSummary) technical.push(['Разбор текста', analysisSummary])
  const second = call.transcriptState?.secondStatus
  const focused = call.transcriptState?.focusedPass
  if (call.transcriptState?.focusedStatus) technical.push(['Повтор по фрагментам', call.transcriptState.focusedStatus === 'failed' ?
    'Не завершён. Использован предыдущий разбор.' : 'Распознано ' + (focused?.filter(l => l.text).length ?? 0) + ' из ' + (focused?.length ?? 0)])
  if (second) technical.push(['Сверка с записью', second === 'processed' ? count(call.transcriptState?.secondPass?.length ?? 0, 'фрагмент', 'фрагмента', 'фрагментов') : second === 'failed' ? 'Ошибка' : 'Недоступна'])
}

function sessionDetails({ technical, call, metrics }: DetailContext) {
  if (typeof metrics.inputFilter === 'string') technical.push(['Фильтр микрофона', metrics.inputFilter === 'webrtc' ? 'WebRTC и уровень речи' : 'По уровню сигнала'])
  if (metrics.noiseReduction === 'local') technical.push(['Шумоподавление', 'Локально перед распознаванием'])
  else if (typeof metrics.noiseReduction === 'string') technical.push(['Шумоподавление Realtime', metrics.noiseReduction === 'near_field' ? 'Для близкого микрофона' : 'Не подтверждено'])
  if (typeof metrics.inputSuppressedMs === 'number') technical.push(['Приглушено вместе с паузами', (metrics.inputSuppressedMs / 1000).toLocaleString('ru-RU', { maximumFractionDigits: 1 }) + ' с'])
  if (typeof metrics.turns === 'number') technical.push(['Ходов диалога', String(metrics.turns)])
  if (typeof metrics.replies === 'number') technical.push(['Ответов', String(metrics.replies)])
  if (typeof metrics.discarded === 'number') technical.push(['Отброшено', String(metrics.discarded)])
  if (typeof metrics.reason === 'string') technical.push(['Завершение', endReasons[metrics.reason] ?? metrics.reason])
  if (typeof metrics.source === 'string') technical.push(['Источник', metrics.source])
  if (call.version > 0) technical.push(['Версия кампании', String(call.version)])
  technical.push(['ID звонка', call.id])
}

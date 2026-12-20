import { existsSync } from 'node:fs'
import { review, Problem } from './domain.ts'
import { mergeLines, markGaps } from './transcript.ts'
import { recipientRefusal } from './analysis.ts'
import type { Call, Config, CampaignVoice } from '../shared.ts'
import { voiceMissing, voiceName } from '../shared.ts'
import { audioPath } from './call-files.ts'
import type { Result } from '../../sip-lab/voice/campaign-contract.ts'

// Reconcile PBX delivery with the last observed media event. A dropped
// session after answer must never be treated as an unanswered retry.
export function applyOutcome(call: Call, response: Result, voice: CampaignVoice, speechkit: boolean, signal: AbortSignal) {
  const dropped = call.status === 'answered' && response.status !== 'answered'
  call.status = dropped ? 'answered' : response.metrics.reason === 'sip_rejected' ? 'rejected' : response.status
  call.transcript = mergeLines(call.transcript, response.transcript)
  call.metrics = response.metrics
  if (dropped) { call.metrics.sessionInterrupted = true; call.error = 'Связь прервалась. Сохранены полученные реплики.' }
  if (String(response.metrics.reason).startsWith('omni_')) {
    call.error = response.metrics.reason === 'omni_unavailable' ? voiceMissing(voice) :
      'Прервалась озвучка голосом «' + voiceName(voice) + '». Проверьте OmniVoice.'
    if (call.status === 'answered') call.metrics.sessionInterrupted = true
  }
  if (call.giga && String(response.metrics.reason).startsWith('giga')) {
    call.error = String(response.metrics.reason).startsWith('gigaam') ?
      'Не удалось обработать речь в GigaAM-v4.' : 'GigaChat Pro недоступен. Проверьте проект и доступ к модели.'
    if (call.status === 'answered') call.metrics.sessionInterrupted = true
  }
  if (call.yandexOnly && String(response.metrics.reason).startsWith('yandex')) {
    call.error = response.metrics.reason === 'yandex_dialog_failed'
      ? 'YandexGPT не смог продолжить диалог. Проверьте доступную запись и текст в журнале.'
      : 'Проверьте доступ к YandexGPT. Автоматическое переключение на другой сервис отключено.'
    if (call.status === 'answered') call.metrics.sessionInterrupted = true
  }
  if (speechkit && String(response.metrics.reason).startsWith('speechkit_')) {
    call.error = response.metrics.reason === 'speechkit_unavailable' ? 'Не удалось подключиться к SpeechKit. Набор отменён. Проверьте сеть и настройки SpeechKit.' :
      'Прервалась обработка речи SpeechKit. Запись и доступный текст можно проверить в журнале.'
    if (call.status === 'answered') call.metrics.sessionInterrupted = true
  }
  if (response.metrics.reason === 'authorization_changed') call.error = 'Не удалось подтвердить разрешение на звонок после подготовки голоса. Набор отменён.'
  if (response.metrics.reason === 't2_unconfirmed') call.error = 'Набор завершён. iPhone не подтвердил переход к вызову абонента.'
  if (response.metrics.reason === 't2_alert_ended') call.error = 'Сеть сообщила о вызове. Соединение завершилось до ответа, причина неизвестна.'
  if (call.status === 'answered') markGaps(call)
  call.durationMs = response.durationMs
  call.recording = existsSync(audioPath(call))
  if (call.status === 'answered' && call.recording && call.metrics.recording === false) call.error = 'Сохранилась только часть аудио. Проверьте запись вручную.'
  if (call.status === 'rejected') call.error = 'Абонент отклонил вызов (Q.850, причина 21). Повтор отключён.'
  if (call.status === 'answered' && !call.recording) call.error = 'Не удалось сохранить аудио'
  if (signal.aborted) call.error = 'Вызов остановлен оператором'
}

export function markFailure(call: Call, config: Config, e: unknown) {
  if (call.status !== 'answered') call.status = 'failed'
  call.error = e instanceof Problem ? e.message : 'Сеанс прерван. Проверьте соединение и настройки.'
  if (call.status === 'answered') {
    call.metrics.sessionInterrupted = true
    call.recording = existsSync(audioPath(call))
    call.transcriptState = { ...call.transcriptState, gaps: call.transcriptState?.gaps ?? [], complete: false }
    call.result = recipientRefusal(config, call) ?? review(call.error)
  }
}

import { routeOptions, voiceProblem, type CallRoute, type Campaign, type CampaignVoice, type PhoneStatus } from '../shared.ts'
import { workingAt } from './queue.ts'

export type DialContext = {
  campaign: Campaign
  phone: PhoneStatus
  active: boolean
  busy: boolean
  blocked: boolean
  onHold: boolean
  approved: boolean
  offline: boolean
}

// Opening the dialog, changing provider or changing voice always starts
// with all permissions off. A retry of the same request retains its ID.
export function unconfirmed(callRoute: CallRoute, gigaVoice: CampaignVoice, request: string, automatic = false) {
  return {
    callRoute, gigaVoice, request, automatic,
    allowCallback: false, consent: false, yandexConsent: false, gigaConsent: false,
  }
}
export type DialForm = ReturnType<typeof unconfirmed>

export function evaluateDial(context: DialContext, form: DialForm, now: number) {
  const { campaign: c, phone, active, busy, blocked, onHold, approved, offline } = context
  const { callRoute, gigaVoice, automatic, consent, yandexConsent, gigaConsent, allowCallback } = form
  const missingVoice = !!voiceProblem(c.config.phone.voice, phone)
  const t2 = phone.transport === 't2'
  const server = t2 || !!phone.vpnHost
  const gigaSpeechkit = callRoute === 'giga-speechkit', giga = gigaSpeechkit || callRoute === 'giga'
  const yandexOnly = callRoute === 'yandex', speechkit = yandexOnly || callRoute === 'speechkit' || gigaSpeechkit
  const speechkitBlocked = speechkit && (automatic && !giga || !phone.speechkitConfigured || (yandexOnly && !phone.yandexDialogConfigured))
  const gigaIssue = [
    !phone.gigaChatConfigured && (server ? 'Проверьте ключ GigaChat на сервере.' : 'Ключ GigaChat недоступен. На Mac откройте «Настроить GigaChat.command» в папке sip-lab, введите Authorization Key и нажмите «Обновить» здесь.'),
    gigaSpeechkit ? !phone.speechkitConfigured && (server ? 'Проверьте ключ SpeechKit на сервере.' : 'В папке sip-lab откройте «Настроить SpeechKit.command» и обновите статус линии.')
      : !phone.gigaamConfigured && 'Проверьте установку GigaAM-v4.',
    voiceProblem(gigaVoice, phone)
  ].filter(Boolean).join(' ')
  const { start: opens, end: closes, timezone: zone } = c.config.phone
  const canRepeat = !t2 && !c.paused && !onHold && c.config.phone.attempts > 1 && workingAt(zone, opens, closes, now)

  const ready = c.version > 0 && approved && !offline && !active && !busy && !blocked &&
    phone.online && phone.registered && !phone.busy
  const missingConsent = !consent || ((gigaSpeechkit || yandexOnly) && !yandexConsent) || (giga && !gigaConsent)
  const unavailable = speechkitBlocked || (giga ? !!gigaIssue : missingVoice)
  const invalidSchedule = (automatic && (onHold || (giga && !canRepeat))) || (allowCallback && c.paused)
  const routeAllowed = !t2 || (gigaSpeechkit && gigaVoice === 'omni' && !automatic && !allowCallback)
  const canStart = ready && routeAllowed && !missingConsent && !unavailable && !invalidSchedule
  return { gigaSpeechkit, giga, yandexOnly, speechkit, speechkitBlocked, gigaIssue, canRepeat, canStart, missingVoice }
}

// Recheck the time window on click. The server independently validates
// the published version and all dial permissions inside its transaction.
export function dialPayload(context: DialContext, form: DialForm, now: number) {
  const { canStart, giga } = evaluateDial(context, form, now)
  if (!canStart) return
  const { callRoute, gigaVoice, request, consent, automatic, allowCallback } = form
  return {
    version: context.campaign.version,
    ...(context.phone.transport === 't2' ? { transport: 't2' as const } : {}),
    requestId: request, consent, automatic,
    ...routeOptions(callRoute, request, gigaVoice),
    ...(giga && automatic ? { retryConsent: request } : {}),
    ...(giga && allowCallback ? { callbackConsent: request } : {})
  }
}

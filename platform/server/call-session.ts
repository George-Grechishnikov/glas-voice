import { fieldRole } from '../field-roles.ts'
import { ensure, now } from './domain.ts'
import { dial } from './telephony.ts'
import { isDoNotCall } from './analysis.ts'
import { endConversation } from './refusal-language.ts'
import { procurement, supplierSpeech, readbackParts, unavailableMessenger } from './commercial.ts'
import { instructions, procurementOpening, procurementTurn, yandexInstructions } from './dialogue.ts'
import { conversationFor, styleAvailable } from './live-conversation.ts'
import { situationGuide } from './situations.ts'
import { activeLesson } from './training.ts'
import { toolDefs } from './tools.ts'
import type { Config } from '../shared.ts'
import { isCampaignVoice } from '../shared.ts'
import { audioPath } from './call-files.ts'
import { stillAuthorized, type ReservedCall } from './call-reservation.ts'
import { callEvents } from './call-events.ts'
import { applyOutcome, markFailure } from './call-outcome.ts'
import { analyzeRecording, completeCall } from './call-completion.ts'

export function transcriptionHints(c: Config) {
  const grain = c.fields.some(f => fieldRole(f) === 'culture') && c.fields.some(f => fieldRole(f) === 'vat')
  const vocabulary = grain ? [
    'зерно', 'ячмень', 'пшеница', 'кукуруза', 'подсолнечник', 'рожь', 'соя', 'рапс',
    'тонна', 'рублей за тонну', 'НДС', 'протеин', 'клейковина', 'влажность', 'натура', 'сорная примесь', 'самовывоз', 'отгрузка'
  ] : []
  return {
    context: ['Телефонный разговор на русском языке.', c.manager, c.name, 'Термины: ' + vocabulary.join(', ')].join(' '),
    keywords: [...vocabulary, ...c.fields.map(f => f.label)]
  }
}

export async function runCall(reservation: ReservedCall, signal: AbortSignal, ownsLine: () => boolean) {
  const { call, campaign, person, previous, speechkit } = reservation
  // No contact cards, supplier transcripts or tools are sent to GigaChat.
  // Only generic examples from the approved index can supplement the script.
  const textOnly = !!(call.giga || call.yandexOnly)
  const config = call.giga
    ? { ...campaign.config, tools: [], knowledge: [] }
    : call.yandexOnly ? { ...campaign.config, tools: [] } : campaign.config

  const journal = callEvents(call, config, signal)
  try {
    // Use the same text-only policy for the stock procurement campaign on
    // both engines. Never import an earlier supplier's terms into this test.
    const isPurchase = procurement(config)
    const hasStyle = styleAvailable(campaign.config)
    const guided = isPurchase && hasStyle && (textOnly || speechkit)
    // Keep transaction and lookup instructions when the speech recognizer
    // is external. A compatible style must not replace the live tool policy.
    const liveTools = config.knowledge.length > 0 || config.tools.some(t => t.enabled && t.trigger !== 'after')
    const lesson = guided && textOnly && hasStyle ? await activeLesson(call) : undefined
    const situations = call.giga && guided ? situationGuide(campaign.config, lesson?.choose, true) : undefined
    const verifyRecipient = guided && hasStyle
    const voice = config.phone.voice
    ensure(isCampaignVoice(voice) && voice === call.profile, 'Обновите голос в версии кампании.', 409)
    const company = call.giga ? undefined : call.company
    const prompt = guided && !liveTools
      ? yandexInstructions(config, company)
      : instructions(config, textOnly ? undefined : previous, company)
    const response = await dial({
      id: call.id, callerId: config.phone.callerId, voice,
      instructions: prompt,
      ...(call.giga ? { giga: true } : {}),
      ...(speechkit ? { speechkit: true } : {}),
      ...(call.yandexOnly ? { yandexOnly: true } : {}),
      ...(guided ? { openingNotice: procurementOpening(campaign.config) } : {}),
      ...(verifyRecipient ? { verifyRecipient: true, localOpeningNotice: procurementOpening(campaign.config, call.company) } : {}),
      ...(isPurchase ? {
        speechGuard: (phrase, user) => supplierSpeech(phrase, user, voice),
        speechParts: readbackParts, stopRequested: isDoNotCall, endConversation,
        ...(guided ? {
          unavailableAction: unavailableMessenger,
          turnGuidance: procurementTurn,
          turnFocus: situations?.focus ?? conversationFor(campaign.config, lesson?.choose, !call.giga)
        } : {})
      } : {}),
      tools: toolDefs(config), recordingPath: audioPath(call), transcriptionHints: transcriptionHints(config), signal,
      ...journal.handlers
    }, async () => ownsLine() && await stillAuthorized(reservation, signal) && ownsLine(), reservation.t2)
    const endedAt = journal.close()
    applyOutcome(call, response, voice, speechkit, signal)
    if (reservation.t2) call.metrics.transport = 't2'
    if (situations) Object.assign(call.metrics, situations.metrics())
    if (lesson) Object.assign(call.metrics, { localModelVersion: lesson.version, localModelMatches: lesson.matches })

    await journal.joinTools()
    if (call.status === 'answered') {
      journal.persist()
      await journal.flush()
      await analyzeRecording(call, config, endedAt, signal, journal.persist, journal.report)
    }
  } catch (error) {
    journal.close()
    await journal.joinTools()
    markFailure(call, config, error)
  }
  call.ended = journal.endedAt ?? now()
  if (call.analysisProgress) journal.report('saving', call.result?.items.length)
  await journal.flush()
  const finished = { ...call }
  delete finished.analysisProgress
  await completeCall(finished, config, person, signal)
}

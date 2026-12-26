import { assessOffer } from './offer-acceptance.ts'
import { one, write, put, pool, pauseNumber } from './store.ts'
import { now, nextContact } from './domain.ts'
import { recover, checkedResult } from './transcript.ts'
import { analyze, recipientRefusal, verifyResult, withConversationDecline } from './analysis.ts'
import { analyzeYandex } from './yandex-analysis.ts'
import { withCallback, planCallback, clearPlan } from './follow-up.ts'
import { reviewRecording, reviewAfterCall } from './local-review.ts'
import { executeAfter } from './tools.ts'
import type { Config, Call, Contact } from '../shared.ts'
import { audioPath, analysisKey } from './call-files.ts'
import { withWhisper } from './asr-worker.ts'
import type { ReportProgress } from './review-jobs.ts'

function emptyReview(call: Call) {
  const prior = call.result
  if (call.edited || !call.ended || !call.recording ||
      call.status !== 'answered' || call.analysis?.status === 'completed' || call.analysis?.localBackup ||
      !prior || prior.refusal !== 'active' || prior.conversationDeclined || prior.action !== 'manager_review' ||
      prior.items.length || prior.stageId || prior.callbackAt || Object.values(prior.fields).some(f => f.value != null) ||
      !call.transcript.some(t => t.speaker === 'user' && t.source !== 'local' && t.text.trim())) return
  return prior
}

// A missing cloud response must not erase statements already in the
// transcript. Never re-send audio, authorize a webhook or retry a call here.
function backupCandidate(call: Call) {
  if (!call.giga && !call.gigaSpeechkit) return emptyReview(call)
}

export function localBackup(config: Config, call: Call, replay?: ReturnType<typeof reviewAfterCall>) {
  const prior = backupCandidate(call)
  if (!prior) return
  const draft = replay ?? reviewAfterCall(config, call)
  if (draft.analysis.status !== 'completed') return
  const reason = call.analysis?.status === 'failed' ? prior.reason : 'Выполнен только локальный разбор.'
  const result = draft.result
  call.result = result.refusal === 'active' && !result.conversationDeclined
    ? { ...result, action: 'manager_review', reason: [reason, result.reason].filter(Boolean).join(' ') }
    : result
  if (call.result.acceptance) delete call.result.acceptance
  call.analysis = { ...(call.analysis ?? draft.analysis), mentions: draft.analysis.mentions, localBackup: true,
    priceCandidates: draft.analysis.priceCandidates, gapPriceConflicts: draft.analysis.gapPriceConflicts }
}

// The stream has stopped. Only the original conversation goes to the
// selected provider. GigaChat conversations use local evidence.
export async function analyzeRecording(call: Call, config: Config, endedAt: string, signal: AbortSignal,
  persist: () => void, report: ReportProgress) {
  const textOnly = !!(call.giga || call.yandexOnly)
  const file = audioPath(call)
  if (call.giga) {
    // Display only the size of the preliminary draft. Do not populate
    // contact fields or schedule actions before both audio checks finish.
    const preview = reviewAfterCall(config, { ...call, ended: endedAt })
    report('transcript', preview.analysis.status === 'completed' ? preview.result.items.length : undefined)
    const draft = await withWhisper(file, signal, async pass => {
      if (signal.aborted) return preview
      await recover(call, file, signal, pass)
      persist()
      if (signal.aborted) return preview
      return reviewRecording(config, { ...call, ended: endedAt }, file, signal, pass, report)
    })
    call.result = draft.result
    call.analysis = draft.analysis
  } else if (call.yandexOnly && call.yandexAnalysis) {
    // Only the original stream goes to Yandex. The verifier waits for
    // recovery to flag missing speech before accepting any readback.
    const receipt: Pick<Call, 'analysis'> = {}
    report('transcript')
    const recovery = (signal.aborted ? Promise.resolve() : recover(call, file, signal))
      .then(() => { report('extraction') })
    const [attempt] = await Promise.all([
      analyzeYandex(config, { ...call, ended: endedAt }, signal, r => { receipt.analysis = r }, recovery), recovery
    ])
    call.analysis = receipt.analysis
    call.result = attempt
  } else {
    report('transcript')
    if (!signal.aborted) await recover(call, file, signal)
    persist()
    report('extraction')
    const key = textOnly || signal.aborted || !call.transcript.some(t => t.speaker === 'user') ? '' : analysisKey()
    call.result = await analyze(config, { ...call, ended: endedAt }, key, signal, r => { call.analysis = r })
  }
  if (!signal.aborted && !call.giga) {
    const finished = { ...call, ended: endedAt }
    if (finished.result) {
      finished.result = finished.analysis?.status === 'completed'
        ? assessOffer(config, finished, withCallback(config, finished, finished.result), finished.analysis)
        : checkedResult(finished, finished.result)
    }
    if (backupCandidate(finished)) {
      const local = await reviewRecording(config, finished, file, signal, undefined, report)
      if (!signal.aborted) localBackup(config, finished, local)
    }
    call.result = finished.result
    call.analysis = finished.analysis
  }
  call.analysisAt = now()
  if (signal.aborted && call.result?.refusal === 'active') {
    // A shutdown or explicit cancellation must disable all automatic
    // actions without deleting terms already supported by the recording.
    call.result = { ...call.result, action: 'manager_review', callbackAt: null,
      reason: 'Обработка прервана. Сверьте черновик с записью.' }
    delete call.result.acceptance
    if (call.analysis) call.analysis.status = 'failed'
  }
}

// The session can end before the extractor returns a receipt, including
// on the local GigaChat route. Preserve only evidence from the final text.
// A cancelled session can retain its facts but never an accepted deal.
export function restoreMissingReview(config: Config, call: Call, cancelled: boolean) {
  if (call.analysis || call.source !== 'platform') return
  const prior = emptyReview(call)
  if (!prior || prior.acceptance || prior.evidence || Object.values(prior.fields).some(f => f.draftRubles != null)) return
  try {
    const draft = reviewAfterCall(config, call)
    if (draft.analysis.status !== 'completed') return
    const checked = verifyResult(config, { ...call, analysis: draft.analysis }, draft.result)
    if (checked.refusal !== 'active' || checked.conversationDeclined || checked.callbackAt ||
        !checked.items.length && !Object.values(checked.fields).some(f => f.value != null)) return
    call.result = { ...checked, action: 'manager_review', callbackAt: null,
      reason: [prior.reason, 'Данные восстановлены из расшифровки без автоматического принятия условий.'].filter(Boolean).join(' ') }
    delete call.result.acceptance
    call.analysis = { ...draft.analysis, localBackup: true,
      status: cancelled || call.metrics.sessionInterrupted || call.error ? 'failed' : 'completed' }
    call.analysisAt = now()
  } catch {
    // An invalid transcript must not prevent the original failure from being saved.
    return
  }
}

export async function completeCall(call: Call, config: Config, person: Contact, signal: AbortSignal) {
  restoreMissingReview(config, call, signal.aborted)
  const textOnly = !!(call.giga || call.yandexOnly)
  if (call.result) {
    // Check the final transcript even when the generation, recording or
    // post-call extractor was cancelled. No callback may trump a refusal.
    const denial = recipientRefusal(config, call)
    if (denial && call.result.refusal === 'active') call.result = denial
    else call.result = signal.aborted ? withConversationDecline(call, call.result) : withCallback(config, call, call.result)
  }
  const finishedNormally = ['phone_closed', 'end_call', 'time_limit', 'silence_timeout']
    .includes(String(call.metrics.reason))
  const readyForActions = !call.analysis?.localBackup && call.status === 'answered' && call.transcriptState?.complete &&
    call.recording && call.transcript.some(line => line.speaker === 'user') &&
    call.result?.action !== 'manager_review'

  if (!textOnly && !signal.aborted && finishedNormally && readyForActions) {
    try { call.tools.push(...await executeAfter(pool, config, call)) } catch { call.error = 'Не удалось подтвердить webhook' }
  }

  // Refusal, callback and contact must become visible in the same commit.
  await write(async q => {
    const live = await one('contacts', person.id, q)
    await put('calls', call, q)
    if (live.lastCallId !== call.id) {
      if (call.result && call.result.refusal !== 'active') await pauseNumber(call.phone, q)
      return
    }
    const next = nextContact(config, live, call)
    const manual = live.planOverride === call.id
    if (call.transcriptState && !call.transcriptState.complete) clearPlan(next)
    if (!signal.aborted && !manual) {
      const current = await one('campaigns', call.campaignId, q)
      const authorized = !call.analysis?.localBackup && current.version === call.version &&
        (!!call.callbackOptIn || !live.paused && live.authorizedVersion === call.version && !call.callbackFrom)
      planCallback(config, next, call, authorized)
      if (!next.callbackJob && (!live.authorizedVersion || live.paused || live.authorizedVersion !== current.version)) next.paused = true
    }
    if (signal.aborted) clearPlan(next)
    if (manual) {
      next.scheduled = live.scheduled
      next.nextAction = live.nextAction ?? (live.scheduled ? 'schedule_date' : 'manager_review')
      next.paused = true
    }
    if (next.result && (next.result.refusal !== 'active' || next.result.conversationDeclined)) clearPlan(next)
    if (next.paused) delete next.authorizedVersion
    await put('contacts', next, q)
    if (call.result && call.result.refusal !== 'active') await pauseNumber(call.phone, q)
  })
}
